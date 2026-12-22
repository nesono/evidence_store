package blob

import (
	"bytes"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strings"
)

// SVGMediaType is the type a checked SVG drawing is served with.
const SVGMediaType = "image/svg+xml"

// MaxSVGBytes bounds how much of a blob is read to check it as an SVG drawing.
// It matches the campaign package limit, the only way an SVG enters the store.
const MaxSVGBytes = 16 << 20

// ErrUnsafeSVG wraps every reason CheckSVG refuses a document.
var ErrUnsafeSVG = errors.New("SVG refused")

const (
	svgNamespace   = "http://www.w3.org/2000/svg"
	xlinkNamespace = "http://www.w3.org/1999/xlink"
	xmlNamespace   = "http://www.w3.org/XML/1998/namespace"
)

// SVG is markup, which is why mediaExt leaves it out: a document that runs
// script or loads from elsewhere would do so with this store's origin. The
// elements below draw, group, reuse and animate shapes and text. Everything
// that can run script, embed HTML, link out or load a resource is absent:
// script, foreignObject, a, image, iframe, style, feImage and other filters.
var svgElements = map[string]bool{
	"svg": true, "g": true, "defs": true, "title": true, "desc": true, "symbol": true, "use": true,
	"path": true, "rect": true, "circle": true, "ellipse": true, "line": true, "polyline": true, "polygon": true,
	"text": true, "tspan": true, "textPath": true,
	"linearGradient": true, "radialGradient": true, "stop": true, "pattern": true,
	"clipPath": true, "mask": true, "marker": true,
	"animate": true, "animateMotion": true, "animateTransform": true, "set": true, "mpath": true,
}

// A fragment reference into the same document is the only reference allowed.
var (
	localHref = regexp.MustCompile(`^#[A-Za-z_][A-Za-z0-9_.:-]*$`)
	localURL  = regexp.MustCompile(`(?i)url\(\s*['"]?#[A-Za-z_][A-Za-z0-9_.:-]*['"]?\s*\)`)
)

// CheckSVG accepts a self-contained SVG drawing: well-formed UTF-8 XML with an
// svg root in the SVG namespace, only the elements in svgElements, no event
// handler attributes, no DOCTYPE or entity declarations, and references only to
// fragments of the same document. Animation may not target an href or an event
// handler. A document that passes draws and animates but cannot run script or
// fetch anything, wherever a browser shows it.
func CheckSVG(data []byte) error {
	if len(data) > MaxSVGBytes {
		return fmt.Errorf("%w: larger than %d bytes", ErrUnsafeSVG, MaxSVGBytes)
	}
	d := xml.NewDecoder(bytes.NewReader(data))
	d.Strict = true
	depth, roots := 0, 0
	for {
		tok, err := d.Token()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return fmt.Errorf("%w: %v", ErrUnsafeSVG, err)
		}
		switch t := tok.(type) {
		case xml.ProcInst:
			if t.Target != "xml" || depth > 0 || roots > 0 {
				return fmt.Errorf("%w: processing instruction %q", ErrUnsafeSVG, t.Target)
			}
		case xml.Directive:
			return fmt.Errorf("%w: DOCTYPE and entity declarations are not allowed", ErrUnsafeSVG)
		case xml.StartElement:
			if depth == 0 {
				roots++
				if roots > 1 || t.Name.Local != "svg" {
					return fmt.Errorf("%w: the document must be one svg element", ErrUnsafeSVG)
				}
			}
			if err := checkSVGElement(t); err != nil {
				return err
			}
			depth++
		case xml.EndElement:
			depth--
		}
	}
	if roots != 1 {
		return fmt.Errorf("%w: no svg element", ErrUnsafeSVG)
	}
	return nil
}

func checkSVGElement(t xml.StartElement) error {
	if t.Name.Space != svgNamespace || !svgElements[t.Name.Local] {
		return fmt.Errorf("%w: element <%s> is not allowed", ErrUnsafeSVG, qualified(t.Name))
	}
	animation := strings.HasPrefix(t.Name.Local, "animate") || t.Name.Local == "set"
	for _, a := range t.Attr {
		name := qualified(a.Name)
		switch {
		case a.Name.Space == "xmlns" || (a.Name.Space == "" && a.Name.Local == "xmlns"):
			if a.Value != svgNamespace && a.Value != xlinkNamespace {
				return fmt.Errorf("%w: namespace %q is not allowed", ErrUnsafeSVG, a.Value)
			}
			continue
		case a.Name.Space != "" && a.Name.Space != xlinkNamespace && a.Name.Space != xmlNamespace:
			return fmt.Errorf("%w: attribute %s is not allowed", ErrUnsafeSVG, name)
		case strings.HasPrefix(strings.ToLower(a.Name.Local), "on"):
			return fmt.Errorf("%w: event handler attribute %s", ErrUnsafeSVG, name)
		case a.Name.Local == "href" && !localHref.MatchString(strings.TrimSpace(a.Value)):
			return fmt.Errorf("%w: %s must reference a fragment of the same document", ErrUnsafeSVG, name)
		}
		if animation && a.Name.Local == "attributeName" {
			target := strings.ToLower(strings.TrimSpace(a.Value))
			if strings.HasPrefix(target, "on") || target == "href" || strings.HasSuffix(target, ":href") {
				return fmt.Errorf("%w: animation of %q is not allowed", ErrUnsafeSVG, a.Value)
			}
		}
		value := strings.ToLower(localURL.ReplaceAllString(a.Value, ""))
		for _, bad := range []string{"url(", "javascript:", "@import", "expression("} {
			if strings.Contains(value, bad) {
				return fmt.Errorf("%w: %s contains %q", ErrUnsafeSVG, name, bad)
			}
		}
	}
	return nil
}

func qualified(n xml.Name) string {
	if n.Space == "" || n.Space == svgNamespace {
		return n.Local
	}
	return n.Space + " " + n.Local
}

package blob

import (
	"testing"

	"github.com/stretchr/testify/assert"
)

const animatedDrawing = `<?xml version="1.0" encoding="UTF-8"?>
<!-- generated -->
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="200" height="100">
  <defs><linearGradient id="road"><stop offset="0" stop-color="#ccc"/></linearGradient>
    <path id="lane" d="M0 50 H200"/></defs>
  <rect width="200" height="100" fill="url(#road)"/>
  <g transform="translate(10 0)" style="fill: url('#road')">
    <circle r="5" cy="50" fill="#06c"><animateMotion dur="4s" repeatCount="indefinite"><mpath xlink:href="#lane"/></animateMotion></circle>
    <rect x="0" y="40" width="20" height="20" opacity="0.5">
      <animate attributeName="opacity" values="0.2;1;0.2" dur="2s" repeatCount="indefinite"/>
      <animateTransform attributeName="transform" type="translate" values="0 0;150 0" dur="4s" repeatCount="indefinite"/>
    </rect>
    <use href="#lane" stroke="#000"/>
    <text x="5" y="15" xml:space="preserve">Follower <tspan font-weight="bold">40 m</tspan> &amp; leader</text>
  </g>
</svg>`

func TestCheckSVGAcceptsAnimatedDrawing(t *testing.T) {
	assert.NoError(t, CheckSVG([]byte(animatedDrawing)))
}

func TestCheckSVGRefusesActiveOrExternalContent(t *testing.T) {
	const open = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">`
	for name, doc := range map[string]string{
		"script":               open + `<script>alert(1)</script></svg>`,
		"event handler":        `<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>`,
		"event handler case":   open + `<rect ONCLICK="alert(1)"/></svg>`,
		"foreign object":       open + `<foreignObject><div xmlns="http://www.w3.org/1999/xhtml">x</div></foreignObject></svg>`,
		"link":                 open + `<a href="https://example.org"><rect/></a></svg>`,
		"image":                open + `<image href="https://example.org/x.png"/></svg>`,
		"style element":        open + `<style>@import url(https://example.org/x.css)</style></svg>`,
		"external use":         open + `<use href="https://example.org/x.svg#a"/></svg>`,
		"data use":             open + `<use xlink:href="data:image/svg+xml;base64,PHN2Zz4="/></svg>`,
		"javascript href":      open + `<use href="javascript:alert(1)"/></svg>`,
		"external fill":        open + `<rect fill="url(https://example.org/x.svg#p)"/></svg>`,
		"external style url":   open + `<rect style="fill:url(#ok);background:url(//example.org/x)"/></svg>`,
		"animated href":        open + `<use href="#a"><set attributeName="href" to="javascript:alert(1)"/></use></svg>`,
		"animated xlink href":  open + `<use href="#a"><animate attributeName="xlink:href" values="#a"/></use></svg>`,
		"animated handler":     open + `<rect><set attributeName="onclick" to="x"/></rect></svg>`,
		"javascript value":     open + `<rect><animate attributeName="fill" values="javascript:alert(1)"/></rect></svg>`,
		"doctype":              `<!DOCTYPE svg [<!ENTITY x "y">]>` + open + `</svg>`,
		"processing":           open + `<?xml-stylesheet href="https://example.org/x.css"?></svg>`,
		"stylesheet before":    `<?xml-stylesheet href="https://example.org/x.css"?>` + open + `</svg>`,
		"no namespace":         `<svg><rect/></svg>`,
		"html namespace":       `<svg xmlns="http://www.w3.org/1999/xhtml"/>`,
		"extra namespace":      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:h="http://www.w3.org/1999/xhtml"/>`,
		"prefixed html":        open + `<h:div xmlns:h="http://www.w3.org/1999/xhtml"/></svg>`,
		"html root":            `<html xmlns="http://www.w3.org/2000/svg"/>`,
		"two roots":            open + `</svg>` + open + `</svg>`,
		"not xml":              `<svg xmlns="http://www.w3.org/2000/svg"><rect></svg>`,
		"empty":                ``,
		"declared latin1":      `<?xml version="1.0" encoding="ISO-8859-1"?>` + open + `</svg>`,
		"events namespace":     open + `<rect ev:event="click" xmlns:ev="http://www.w3.org/2001/xml-events"/></svg>`,
		"filter loading image": open + `<filter><feImage href="https://example.org/x.png"/></filter></svg>`,
	} {
		t.Run(name, func(t *testing.T) {
			assert.ErrorIs(t, CheckSVG([]byte(doc)), ErrUnsafeSVG)
		})
	}
}

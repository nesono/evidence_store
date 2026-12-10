package server

import (
	"context"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/nesono/evidence-store/internal/api"
	"github.com/nesono/evidence-store/internal/auth"
	"github.com/nesono/evidence-store/internal/blob"
	"github.com/nesono/evidence-store/internal/config"
	"github.com/nesono/evidence-store/internal/ratelimit"
	"github.com/nesono/evidence-store/internal/store"
	"github.com/nesono/evidence-store/internal/weather"
	"github.com/nesono/evidence-store/web"
)

type Server struct {
	httpServer *http.Server
	pool       *pgxpool.Pool
}

// SSO carries whichever login front ends are configured. Both may be nil, and
// both may be set: a company moving between protocols will have a period where
// each is somebody's way in.
//
// They are built in cmd/server rather than here because discovering an issuer
// or fetching provider metadata is network I/O that can fail, and here there
// would be nowhere to report it.
type SSO struct {
	OIDC *auth.OIDCProvider
	SAML *auth.SAMLProvider
}

// New builds the router.
func New(cfg *config.Config, pool *pgxpool.Pool, blobs blob.Store, sso SSO) *Server {
	r := chi.NewRouter()

	r.Use(middleware.RequestID)
	r.Use(middleware.Recoverer)
	r.Use(func(next http.Handler) http.Handler {
		timed := middleware.Timeout(30 * time.Second)(next)
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/api/v1/blobs" || strings.HasPrefix(r.URL.Path, "/api/v1/blobs/") || strings.HasPrefix(r.URL.Path, "/media/") {
				controller := http.NewResponseController(w)
				_ = controller.SetReadDeadline(time.Time{})
				_ = controller.SetWriteDeadline(time.Time{})
				next.ServeHTTP(w, r)
				return
			}
			timed.ServeHTTP(w, r)
		})
	})

	// Which build this is. Public for the same reason /healthz is, and because
	// the page names it before anybody has logged in.
	r.Get("/version", api.NewVersionHandler().Get)

	r.Get("/healthz", func(w http.ResponseWriter, r *http.Request) {
		if err := pool.Ping(r.Context()); err != nil {
			http.Error(w, "database unavailable", http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok")) // a health probe that hung up wants nothing
	})

	evidenceStore := store.NewEvidenceStoreWithCache(pool, cfg.AnalyticsCacheTTL)
	inheritanceStore := store.NewInheritanceStore(pool)

	principalStore := store.NewPrincipalStore(pool)
	sessionStore := store.NewSessionStore(pool)

	evidenceAPI := api.NewEvidenceHandler(evidenceStore, inheritanceStore, cfg, blobs)
	inheritanceAPI := api.NewInheritanceHandler(inheritanceStore)
	analyticsAPI := api.NewAnalyticsHandler(evidenceStore, cfg)
	blobAPI := api.NewBlobHandler(blobs, cfg.Blob.MaxBytes, cfg.Blob.SigningKey)
	campaignAPI := api.NewCampaignHandler(store.NewCampaignStore(pool), blobs)
	r.Get("/media/{ref}", blobAPI.Playback)
	r.Head("/media/{ref}", blobAPI.Playback)
	// Mounted whether or not EVIDENCE_AUTH_DB is on. Issuing keys before
	// flipping the switch is a reasonable way to prepare a cutover, so the
	// handler reports the setting rather than refusing to work without it.
	principalAPI := api.NewPrincipalHandler(principalStore, cfg.Auth.DB)
	meAPI := api.NewMeHandler(cfg.Auth.DB, api.LoginMethods{OIDC: sso.OIDC != nil, SAML: sso.SAML != nil})

	// An empty endpoint means the operator has switched the lookup off, and the
	// handler is given no provider rather than not being routed: a form whose
	// button does nothing at all is worse than one that says why.
	var weatherProvider weather.Provider
	if cfg.Weather.Endpoint != "" {
		weatherProvider = weather.NewOpenMeteo(cfg.Weather.Endpoint, cfg.Weather.Timeout)
	}
	weatherAPI := api.NewWeatherHandler(weatherProvider)

	// Authentication establishes who is calling; each route then states the
	// permission it needs. Rate limiting stays after authentication so its
	// buckets can eventually key on the principal rather than the token, and so
	// an unauthenticated flood is still rejected before it costs anything.
	//
	// Both key sources are live at once when both are configured, and the env
	// keys come first because checking them costs no round trip. That is the
	// migration path: issue database keys, move pipelines over one at a time,
	// and clear EVIDENCE_API_KEYS when the last one has moved.
	authenticator := auth.Chain{auth.NewStaticKeyAuthenticator(cfg.APIKeys)}
	if cfg.Auth.DB {
		authenticator = append(authenticator,
			auth.NewDBKeyAuthenticator(principalStore, slog.Default()))
	}
	// A session reads a cookie where the others read a header, which is the
	// case the chain was built for: CI keys and human logins on one endpoint.
	// Mounted whenever the principals table is live, so a session outlives a
	// change to the login configuration rather than stranding everyone who is
	// already signed in.
	if cfg.Auth.DB {
		authenticator = append(authenticator,
			auth.NewSessionAuthenticator(sessionStore, slog.Default()))
	}

	// What ways in this deployment has, for a caller who has not come in yet.
	// Mounted whether or not SSO is configured, because "no" is an answer the
	// page needs just as much as "yes".
	r.Get("/auth/config", meAPI.AuthConfig)

	// The login flows, outside /api/v1: these are browser navigations, not API
	// calls, and a login route has to be reachable by somebody who is not yet
	// authenticated — which is the whole point of it.
	if sso.OIDC != nil || sso.SAML != nil {
		ssoAPI := api.NewSSOHandler(api.SSODeps{
			OIDC:        sso.OIDC,
			SAML:        sso.SAML,
			Principals:  principalStore,
			Sessions:    sessionStore,
			SAMLPending: store.NewSAMLRequestStore(pool),
			RoleMap:     cfg.Auth.RoleMap,
			OIDCConfig:  cfg.Auth.OIDC,
			Session:     cfg.Auth.Session,
			Logger:      slog.Default(),
		})

		// Logging out is the same act whichever front end started the session.
		r.Post("/auth/logout", ssoAPI.Logout)

		if sso.OIDC != nil {
			r.Get("/auth/login", ssoAPI.Login)
			r.Get("/auth/callback", ssoAPI.Callback)
		}
		if sso.SAML != nil {
			r.Get(auth.SAMLMetadataPath, ssoAPI.SAMLMetadata)
			r.Get(auth.SAMLLoginPath, ssoAPI.SAMLLogin)
			// A form POST from the provider's origin, which is why the request
			// id it answers is remembered server-side rather than in a cookie.
			r.Post(auth.SAMLACSPath, ssoAPI.SAMLACS)
		}
	}

	r.Route("/api/v1", func(r chi.Router) {
		r.Use(auth.Authenticate(authenticator))
		// After authentication, because it only applies to callers who arrived
		// with a cookie, and only authentication knows which those are.
		r.Use(auth.RequireCSRF)
		r.Use(ratelimit.Middleware(cfg.RateLimit))

		r.With(auth.Require(auth.PermEvidenceWrite)).Post("/evidence", evidenceAPI.Create)
		r.With(auth.Require(auth.PermEvidenceWrite)).Post("/evidence/batch", evidenceAPI.CreateBatch)
		r.With(auth.Require(auth.PermEvidenceRead)).Get("/evidence", evidenceAPI.List)
		r.With(auth.Require(auth.PermEvidenceRead)).Get("/evidence/distinct", evidenceAPI.Distinct)
		r.With(auth.Require(auth.PermEvidenceRead)).Get("/evidence/{id}", evidenceAPI.Get)

		r.With(auth.Require(auth.PermEvidenceWrite), auth.Require(auth.PermBlobWrite)).Post("/campaigns/import", campaignAPI.Import)
		r.With(auth.Require(auth.PermEvidenceRead)).Get("/campaigns", campaignAPI.List)
		r.With(auth.Require(auth.PermEvidenceRead)).Get("/campaigns/{id}", campaignAPI.Get)
		r.With(auth.Require(auth.PermEvidenceRead), auth.Require(auth.PermBlobRead)).Get("/campaigns/{id}/package", campaignAPI.Download)
		r.With(auth.Require(auth.PermEvidenceRead), auth.Require(auth.PermBlobRead)).Head("/campaigns/{id}/package", campaignAPI.Download)
		r.With(auth.Require(auth.PermEvidenceWrite)).Post("/campaign-attempts", campaignAPI.CreateAttempt)
		r.With(auth.Require(auth.PermEvidenceRead)).Get("/campaign-attempts", campaignAPI.ListAttempts)
		r.With(auth.Require(auth.PermEvidenceRead)).Get("/campaign-attempts/{id}", campaignAPI.GetAttempt)
		r.With(auth.Require(auth.PermEvidenceWrite)).Put("/campaign-attempts/{id}", campaignAPI.SaveAttempt)
		r.With(auth.Require(auth.PermEvidenceWrite)).Post("/campaign-attempts/{id}/finalize", campaignAPI.FinalizeAttempt)
		r.With(auth.Require(auth.PermEvidenceRead)).Get("/campaign-executions", campaignAPI.ListExecutions)
		r.With(auth.Require(auth.PermEvidenceRead)).Get("/campaign-executions/{id}", campaignAPI.GetExecution)
		r.With(auth.Require(auth.PermEvidenceWrite)).Post("/campaign-executions", campaignAPI.CreateExecution)
		r.With(auth.Require(auth.PermEvidenceWrite)).Put("/campaign-executions/{id}/state", campaignAPI.SetExecutionClosed)
		r.With(auth.Require(auth.PermEvidenceWrite)).Put("/campaign-executions/{id}/context", campaignAPI.SetExecutionContext)

		// Declaring that one branch inherits another's evidence rewrites what
		// the store answers about code nobody tested. DESIGN.md section 8 has
		// always called that an elevated operation; only admin holds it.
		r.With(auth.Require(auth.PermInheritanceWrite)).Post("/inheritance", inheritanceAPI.Create)
		r.With(auth.Require(auth.PermInheritanceRead)).Get("/inheritance", inheritanceAPI.List)

		r.With(auth.Require(auth.PermAnalyticsRead)).Get("/analytics/summary", analyticsAPI.Summary)
		r.With(auth.Require(auth.PermAnalyticsRead)).Get("/analytics/tests", analyticsAPI.Tests)
		r.With(auth.Require(auth.PermAnalyticsRead)).Get("/analytics/clusters", analyticsAPI.Clusters)

		// A read: it writes nothing, and anyone who may read a record may look
		// up the weather that would go on one. There is no weather:read.
		r.With(auth.Require(auth.PermEvidenceRead)).Get("/weather", weatherAPI.Get)

		r.With(auth.Require(auth.PermBlobWrite)).Post("/blobs", blobAPI.Upload)
		r.With(auth.Require(auth.PermBlobRead)).Get("/blobs/{ref}", blobAPI.Get)
		r.With(auth.Require(auth.PermBlobRead)).Head("/blobs/{ref}", blobAPI.Get)
		r.With(auth.Require(auth.PermBlobRead)).Get("/blobs/{ref}/url", blobAPI.PlaybackURL)

		// Who is calling, for a client deciding what to offer them. The only
		// route here asserting no permission: authentication has already run,
		// and a principal holding nothing still deserves to be told so.
		r.Get("/me", meAPI.Get)

		// Administering the identities that authenticate against this store.
		// There is no delete: revocation is a timestamp, so that evidence
		// already attributed to a principal still names something.
		r.Route("/principals", func(r chi.Router) {
			r.Use(auth.Require(auth.PermPrincipalAdmin))
			r.Get("/", principalAPI.List)
			r.Post("/", principalAPI.Create)
			r.Put("/{id}/roles", principalAPI.ReplaceRoles)
			r.Post("/{id}/disable", principalAPI.Disable)
			r.Post("/{id}/enable", principalAPI.Enable)
			r.Post("/{id}/rotate", principalAPI.Rotate)
		})
	})

	// SCIM 2.0, for a directory that provisions people here rather than waiting
	// for them to log in. Outside /api/v1 deliberately: it is somebody else's
	// protocol, with its own resource shapes and its own error envelope, and
	// bending it into this store's REST conventions would produce answers a
	// conforming client cannot read.
	//
	// Guarded by principal:admin for now, which is the same authority the
	// Access tab needs to do these things by hand. Phase 4 of #146 gives
	// provisioning its own permission and role, so that the token a directory
	// holds cannot also administer the store.
	// The same group-to-role answer the login path uses, so that a group means
	// the same thing however this store hears about it.
	rolesFor := func(groups []string) []string {
		return auth.RolesForGroups(cfg.Auth.RoleMap, groups)
	}
	scimAPI := api.NewSCIMHandler(store.NewSCIMStore(pool), rolesFor, slog.Default())
	r.Route("/scim/v2", func(r chi.Router) {
		r.Use(auth.Authenticate(authenticator))
		r.Use(auth.Require(auth.PermSCIMProvision))

		// What a provisioner reads before it will provision anything: which
		// optional parts of SCIM this store answers, what can be provisioned,
		// and which attributes it actually keeps. Behind the same permission as
		// the rest — a client that cannot provision has no use for them, and an
		// unauthenticated description of a store's identity model is a gift to
		// somebody deciding whether to bother attacking it.
		r.Get("/ServiceProviderConfig", scimAPI.ServiceProviderConfig)
		r.Get("/ResourceTypes", scimAPI.ResourceTypes)
		r.Get("/Schemas", scimAPI.Schemas)

		r.Get("/Users", scimAPI.ListUsers)
		r.Post("/Users", scimAPI.CreateUser)
		r.Get("/Users/{id}", scimAPI.GetUser)
		r.Put("/Users/{id}", scimAPI.ReplaceUser)
		r.Patch("/Users/{id}", scimAPI.PatchUser)
		r.Delete("/Users/{id}", scimAPI.DeleteUser)

		// Groups are where a role comes from. A group with no entry in
		// EVIDENCE_GROUP_ROLE_MAP grants nothing, which is what keeps pointing
		// this store at a company directory from handing every employee an
		// account that can write.
		r.Get("/Groups", scimAPI.ListGroups)
		r.Post("/Groups", scimAPI.CreateGroup)
		r.Get("/Groups/{id}", scimAPI.GetGroup)
		r.Put("/Groups/{id}", scimAPI.ReplaceGroup)
		r.Patch("/Groups/{id}", scimAPI.PatchGroup)
		r.Delete("/Groups/{id}", scimAPI.DeleteGroup)
	})

	r.Handle("/*", web.StaticHandler())

	return &Server{
		httpServer: &http.Server{
			Addr:    cfg.ListenAddr,
			Handler: r,
			// The body may now be a few megabytes of screenshot from a tester on
			// a phone tether, which the previous 10s read timeout would cut off
			// mid-upload. Headers keep the short deadline, so a connection that
			// dawdles before saying anything is still dropped promptly.
			ReadHeaderTimeout: 10 * time.Second,
			ReadTimeout:       60 * time.Second,
			WriteTimeout:      30 * time.Second,
			IdleTimeout:       60 * time.Second,
		},
		pool: pool,
	}
}

func (s *Server) Handler() http.Handler {
	return s.httpServer.Handler
}

func (s *Server) Start() error {
	slog.Info("server starting", "addr", s.httpServer.Addr)
	return s.httpServer.ListenAndServe()
}

func (s *Server) Shutdown(ctx context.Context) error {
	slog.Info("server shutting down")
	return s.httpServer.Shutdown(ctx)
}

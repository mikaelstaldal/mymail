package handler

import (
	"context"
	"errors"

	"github.com/mikaelstaldal/mymail/internal/api"
	"github.com/mikaelstaldal/mymail/internal/lda"
	"github.com/mikaelstaldal/mymail/internal/renderers"
	"github.com/mikaelstaldal/mymail/internal/repository"
)

// SetRenderers installs the startup snapshot of the browser renderer registry.
// Without one the registry is empty: nothing is registered, so every non-null
// selection and every use_renderer filter is rejected.
func (h *Handler) SetRenderers(registry *renderers.Registry) { h.renderers = registry }

// registered reports whether id names a registration, available or not.
// Unavailable registrations (an unsupported protocol) can still be selected:
// the UI then offers the original view, as for a removed registration.
func (h *Handler) registered(id string) bool {
	_, ok := h.renderers.Lookup(id) // Lookup is nil-safe
	return ok
}

// validateRendererFilter enforces the renderer half of filter validation that
// needs the registry: use_renderer requires a registered renderer_id, and every
// other action requires it absent or null. repository.validateFilter repeats
// the shape check for callers that bypass the handler.
func (h *Handler) validateRendererFilter(f api.Filter) error {
	id, ok := f.RendererID.Get()
	if f.Action == api.FilterActionUseRenderer {
		if !ok {
			return badRequest("renderer_id is required for use_renderer")
		}
		if !h.registered(id) {
			return badRequest("renderer is not registered")
		}
	} else if ok {
		return badRequest("renderer_id is only allowed for use_renderer")
	}
	return nil
}

func (h *Handler) RenderersGet(context.Context) ([]api.Renderer, error) {
	out := []api.Renderer{}
	for _, r := range h.renderers.List() { // List is nil-safe
		out = append(out, api.Renderer{
			ID:          r.ID,
			Name:        r.Name,
			Revision:    r.Revision,
			Protocol:    r.Protocol,
			Available:   r.Available,
			Permissions: api.RendererPermissions{Raw: r.Permissions.Raw},
		})
	}
	return out, nil
}

func (h *Handler) MessagesIDRendererPut(ctx context.Context, req *api.MessagesIDRendererPutReq, p api.MessagesIDRendererPutParams) (api.MessagesIDRendererPutRes, error) {
	var selected *string
	if id, ok := req.RendererID.Get(); ok {
		if !h.registered(id) {
			return &api.MessagesIDRendererPutBadRequest{Error: "renderer is not registered"}, nil
		}
		selected = &id
	}
	err := h.messages.SetRenderer(ctx, int64(p.ID), selected)
	switch {
	case err == nil:
		return &api.MessagesIDRendererPutNoContent{}, nil
	case errors.Is(err, repository.ErrNotFound):
		return &api.MessagesIDRendererPutNotFound{Error: "message not found"}, nil
	case errors.Is(err, repository.ErrRendererIneligible):
		return &api.MessagesIDRendererPutBadRequest{Error: ineligibleMessage}, nil
	}
	return nil, err
}

const ineligibleMessage = "message is not eligible for a renderer: it has no stored raw content or is in Drafts or Scheduled"

// errUnparseableRaw aborts a reapplication whose stored raw message header does not parse.
var errUnparseableRaw = errors.New("stored message cannot be parsed")

func (h *Handler) MessagesReapplyRenderersPost(ctx context.Context, req *api.MessagesReapplyRenderersPostReq) (api.MessagesReapplyRenderersPostRes, error) {
	ids := make([]int64, len(req.Ids))
	for i, id := range req.Ids {
		ids[i] = int64(id)
	}
	// The selector runs under the database writer lock, once per message, so it
	// parses only the header (as delivery does for the fields filters match),
	// never MIME bodies or HTML.
	err := h.messages.ReapplyRenderers(ctx, ids, func(raw []byte, filters []api.Filter) (*string, error) {
		pm, err := lda.ParseFilterHeaders(raw)
		if err != nil {
			return nil, errUnparseableRaw
		}
		return lda.RendererSelection(pm, filters), nil
	})
	switch {
	case err == nil:
		return &api.MessagesReapplyRenderersPostNoContent{}, nil
	case errors.Is(err, repository.ErrNotFound):
		return &api.MessagesReapplyRenderersPostNotFound{Error: "message not found"}, nil
	case errors.Is(err, repository.ErrRendererIneligible):
		return &api.MessagesReapplyRenderersPostBadRequest{Error: ineligibleMessage}, nil
	case errors.Is(err, errUnparseableRaw):
		return &api.MessagesReapplyRenderersPostBadRequest{Error: err.Error()}, nil
	case errors.Is(err, repository.ErrInvalidIDs):
		return &api.MessagesReapplyRenderersPostBadRequest{Error: err.Error()}, nil
	}
	return nil, err
}

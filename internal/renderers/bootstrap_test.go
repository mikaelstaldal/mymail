package renderers

import (
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"
)

// runNodeTests runs node:test files, skipping when node is unavailable
// (build.sh requires it, so the full build always runs them).
func runNodeTests(t *testing.T, files ...string) {
	t.Helper()
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not on PATH")
	}
	out, err := exec.Command(node, append([]string{"--test", "--test-reporter=dot"}, files...)...).CombinedOutput()
	require.NoError(t, err, string(out))
}

// TestBootstrapProtocol runs the frame bootstrap's protocol and lifecycle
// tests (testdata/bootstrap.test.mjs).
func TestBootstrapProtocol(t *testing.T) {
	runNodeTests(t, "testdata/bootstrap.test.mjs")
}

// TestFirstPartyRenderers discovers tests for every repository registration.
// Requiring tests per manifest prevents a new renderer from silently escaping coverage.
func TestFirstPartyRenderers(t *testing.T) {
	manifests, err := filepath.Glob("../../renderers/*/manifest.json")
	require.NoError(t, err)
	require.NotEmpty(t, manifests)
	for _, manifest := range manifests {
		dir := filepath.Dir(manifest)
		t.Run(filepath.Base(dir), func(t *testing.T) {
			tests, err := filepath.Glob(filepath.Join(dir, "test", "*.test.mjs"))
			require.NoError(t, err)
			require.NotEmpty(t, tests, "every first-party renderer must supply Node tests")
			runNodeTests(t, tests...)
		})
	}
}

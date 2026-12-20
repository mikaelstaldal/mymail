package renderers

import (
	"os/exec"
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

// TestDMARCExample runs the shipped DMARC example's tests: ZIP and XML
// limits, report validation and rendering.
func TestDMARCExample(t *testing.T) {
	runNodeTests(t, "../../examples/renderers/dmarc/test/dmarc.test.mjs")
}

package repository

import (
	"testing"

	"github.com/mikaelstaldal/go-server-common/devicegrant"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// A shared schema change requires an explicit app migration, not silently changing history.
func TestDeviceSchemaMatchesSharedVersion(t *testing.T) {
	assert.Equal(t, devicegrant.DDL, deviceSchemaV7)
}

// The admission migration is frozen from v1.18.0; a later library change to
// AdmissionDDL needs a new migration rather than an edit to this one.
func TestDeviceAdmissionSchemaMatchesSharedVersion(t *testing.T) {
	assert.Equal(t, devicegrant.AdmissionDDL, deviceAdmissionSchemaV17)
	require.Len(t, migrations, 17)
	assert.Equal(t, []string{deviceAdmissionSchemaV17}, migrations[16], "the admission table is user_version 17")
}

package lda

var RunCoreForTest = runCore

var OpenLDATestDBForTest = openLDATestDB

func attackerMessage(from, msgID string) []byte {
	return []byte("From: " + from + "\r\nTo: me@example.com\r\nSubject: hi\r\nMessage-ID: <" + msgID + ">\r\nDate: Mon, 19 Oct 2026 10:00:00 +0000\r\n\r\nhello\r\n")
}

var DecodeFromFieldsForTest = decodeFromFields

var ParseMbxDateForTest = parseMbxDate

var ParseFromTimestampForTest = parseFromTimestamp

var OpenImportTestDBForTest = openImportTestDB

var ImportMboxForTest = importMbox

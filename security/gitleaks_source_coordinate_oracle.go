package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"regexp"
)

const genericAPIKeyRuleRegex = `(?i)[\w.-]{0,50}?(?:access|auth|(?-i:[Aa]pi|API)|credential|creds|key|passw(?:or)?d|secret|token)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([\w.=-]{10,150}|[a-z0-9][a-z0-9+/]{11,}={0,3})(?:[\x60'"\s;]|\\[nr]|$)`
const expectedPatternDigest = "7495022a38032a23021a467d3489c2092ffc4d38de187712c81413ef3cdbf7fa"

type inputRecord struct {
	ID   string `json:"id"`
	Line string `json:"line"`
	FragmentLineIndex int `json:"fragment_line_index"`
}

type outputRecord struct {
	ID          string `json:"id"`
	StartColumn int    `json:"start_column"`
	EndColumn   int    `json:"end_column"`
}

func fail() {
	fmt.Fprintln(os.Stderr, "independent Go source-coordinate oracle failed")
	os.Exit(1)
}

func main() {
	input, err := io.ReadAll(os.Stdin)
	if err != nil {
		fail()
	}

	var records []inputRecord
	if err := json.Unmarshal(input, &records); err != nil {
		fail()
	}

	digest := sha256.Sum256([]byte(genericAPIKeyRuleRegex))
	if hex.EncodeToString(digest[:]) != expectedPatternDigest {
		fail()
	}

	pattern, err := regexp.Compile(genericAPIKeyRuleRegex)
	if err != nil {
		fail()
	}

	output := make([]outputRecord, 0, len(records))
	for _, record := range records {
		matches := pattern.FindAllStringIndex(record.Line, -1)
		if len(matches) != 1 || record.FragmentLineIndex < 0 {
			fail()
		}
		// Gitleaks v8.30.1 locates the full regex match. Its location()
		// implementation retains the previous newline byte index rather than
		// the byte after it, shifting columns by one after the first added line
		// in a zero-context Git diff fragment.
		lineOffset := 0
		if record.FragmentLineIndex > 0 {
			lineOffset = 1
		}
		output = append(output, outputRecord{
			ID:          record.ID,
			StartColumn: matches[0][0] + 1 + lineOffset,
			EndColumn:   matches[0][1] + lineOffset,
		})
	}

	if err := json.NewEncoder(os.Stdout).Encode(output); err != nil {
		fail()
	}
}

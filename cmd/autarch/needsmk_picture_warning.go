package main

import (
	"regexp"
	"strings"
	"unicode"

	"github.com/mistakeknot/autarch/internal/homeask"
)

// Strip hosted URLs before looking for filenames, including paths in their
// queries and fragments. A balanced pair of parentheses can be part of the
// URL, but a Markdown link's closing delimiter ends the match.
var pictureURL = regexp.MustCompile("(?i)(?:^|[\\s\\pZ(<\\[=<>\"'`*_:,;!?|—])(?:[a-z][a-z0-9+.-]*:)?//[^/\\s\\pZ()<>\"'`|](?:[^\\s\\pZ()<>\"'`|]|\\([^\\s\\pZ()<>\"'`|]*\\))*")

const pictureBoundary = "(?:$|[\\s\\pZ)\\]}>\"'`,;:!?*|#])"

var localPicturePath = regexp.MustCompile(`(?i)[\pL\pN_~/\\+)-]\.(?:png|jpe?g|gif|webp)\.?_{0,3}` + pictureBoundary)

// The evidence preparer has already validated imports and normalized them to
// references. URL evidence can supply context but does not embed a picture.
func mentionsUnattachedPicture(title string, ask, move map[string]any) bool {
	evidence, _ := ask["evidence"].(homeask.EvidenceList)
	captionMentionsPicture := false
	for _, item := range evidence {
		if item.Image != nil || (item.Before != nil && item.Before.Image != nil) || (item.After != nil && item.After.Image != nil) {
			return false
		}
		captionMentionsPicture = captionMentionsPicture || textMentionsPicture(item.Caption)
	}

	machine, _ := ask["machine"].(map[string]any)
	if captionMentionsPicture || textMentionsPicture(title) || pictureInFields(ask, "subject", "question", "stopped", "recommendation", "steps") ||
		pictureInFields(machine, "detail") || pictureInOptions(ask["options"], "label", "instruction") {
		return true
	}
	questions, _ := ask["questions"].([]any)
	for _, value := range questions {
		question, _ := value.(map[string]any)
		if pictureInFields(question, "prompt", "recommendation") || pictureInOptions(question["options"], "label", "detail") {
			return true
		}
	}
	return textMentionsPicture(move)
}

func pictureInFields(object map[string]any, fields ...string) bool {
	for _, field := range fields {
		if textMentionsPicture(object[field]) {
			return true
		}
	}
	return false
}

func pictureInOptions(value any, fields ...string) bool {
	options, _ := value.([]any)
	for _, value := range options {
		option, _ := value.(map[string]any)
		if pictureInFields(option, fields...) {
			return true
		}
	}
	return false
}

// Moves are strict JSON objects. Check their strings, including script args
// and recovery paths, without reading or resolving any path named there.
func textMentionsPicture(value any) bool {
	switch value := value.(type) {
	case string:
		localText := pictureURL.ReplaceAllStringFunc(value, func(match string) string {
			scheme, _, _ := strings.Cut(match, "//")
			scheme = strings.TrimLeftFunc(scheme, func(r rune) bool {
				return unicode.IsSpace(r) || unicode.IsPunct(r) || unicode.IsSymbol(r)
			})
			// The scheme pattern can absorb dotted prose before file://.
			if dot := strings.LastIndexByte(scheme, '.'); strings.EqualFold(scheme[dot+1:], "file:") {
				return match
			}
			return " "
		})
		return localPicturePath.MatchString(localText)
	case map[string]any:
		for _, field := range value {
			if textMentionsPicture(field) {
				return true
			}
		}
	case []any:
		for _, item := range value {
			if textMentionsPicture(item) {
				return true
			}
		}
	}
	return false
}

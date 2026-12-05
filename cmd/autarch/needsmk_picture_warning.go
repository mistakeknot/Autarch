package main

import (
	"regexp"

	"github.com/mistakeknot/autarch/internal/homeask"
)

// Strip hosted URLs before looking for filenames so paths in their queries
// and fragments are treated as part of the URL. A file:/// path is local.
var hostedPictureURL = regexp.MustCompile("(?i)(?:^|[\\s\\pZ(<\\[=\"'`])(?:https?://|//)[^/\\s<>\"'`][^\\s<>\"'`]*")

const pictureBoundary = "(?:$|[\\s\\pZ)\\]}>\"'`,;:!?])"

var localPicturePath = regexp.MustCompile(`(?i)[\pL\pN_~/\\-]\.(?:png|jpe?g|gif|webp)\.?` + pictureBoundary)

// The evidence preparer has already validated imports and normalized them to
// references. URL evidence can supply context but does not embed a picture.
func mentionsUnattachedPicture(ask, move map[string]any) bool {
	evidence, _ := ask["evidence"].(homeask.EvidenceList)
	for _, item := range evidence {
		if item.Image != nil || (item.Before != nil && item.Before.Image != nil) || (item.After != nil && item.After.Image != nil) {
			return false
		}
	}
	for _, field := range []string{"subject", "question", "stopped"} {
		if textMentionsPicture(ask[field]) {
			return true
		}
	}
	options, _ := ask["options"].([]any)
	for _, value := range options {
		option, _ := value.(map[string]any)
		if textMentionsPicture(option["label"]) || textMentionsPicture(option["instruction"]) {
			return true
		}
	}
	return textMentionsPicture(move)
}

// Moves are strict JSON objects. Check their strings, including script args
// and recovery paths, without reading or resolving any path named there.
func textMentionsPicture(value any) bool {
	switch value := value.(type) {
	case string:
		return localPicturePath.MatchString(hostedPictureURL.ReplaceAllString(value, " "))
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

#!/usr/bin/env bash
# Reviewable inventory of strictly-merged remote branches (`--merged=origin/main`)
# Generated locally during Phase 6 cleanup prep. DO NOT auto-execute without owner review.
# Excluded: origin/main, origin/HEAD
#
# Verified via:
#   git for-each-ref --format='%(refname:short) %(objectname:short)' --merged=origin/main refs/remotes/origin/

set -euo pipefail

# 5 strictly-merged remote branches on origin (ancestors of origin/main @ da4c4ef4):
#   1. origin/claude/beautiful-noether-qg0ix8   (7abc0332)
#   2. origin/claude/epic-babbage-9o8ujw        (248bdf18)
#   3. origin/codex/feedback-review-followups   (5845883b)
#   4. origin/codex/restore-feedback-diagnostics (7eb99b89)
#   5. origin/codex/tally-demo-readme           (bbcb47c0)

# Uncomment after review to delete these strictly-merged remote branches:
# git push origin --delete claude/beautiful-noether-qg0ix8
# git push origin --delete claude/epic-babbage-9o8ujw
# git push origin --delete codex/feedback-review-followups
# git push origin --delete codex/restore-feedback-diagnostics
# git push origin --delete codex/tally-demo-readme

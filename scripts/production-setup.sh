#!/usr/bin/env bash
# Walks the owner through putting Tally into production (#23), one step at a time.
# Each step says what it does, shows its command, and runs only when you answer y.
# Secrets are typed at wrangler's own prompt, so they never appear on screen or in shell history.
# Run it from the repo root on your own machine, logged in to wrangler: bash scripts/production-setup.sh
set -euo pipefail

MODE=production
# The Worker and database that cloudflare.config.ts names for this mode. Wrangler does not read that file, so its
# commands are given the Worker by name; cf's database commands take the database ID.
WORKER=tally-production
DATABASE=97a4d15e-58a4-4067-b74e-6101195c6493
HOST=tally.thesuperhuman.us

bold() { printf '\n\033[1m%s\033[0m\n' "$1"; }

# step "title" "what it does" command...
step() {
	local title=$1 what=$2
	shift 2
	bold "$title"
	printf '%s\n\n  $ %s\n\n' "$what" "$*"
	while true; do
		read -r -p "Run it? [y = run, s = skip, q = quit] " answer
		case $answer in
		y) "$@" && return 0 || { echo "That step failed. Fix it and run this script again; finished steps are safe to repeat."; exit 1; } ;;
		s) echo "Skipped."; return 0 ;;
		q) echo "Stopped. Run the script again to carry on."; exit 0 ;;
		esac
	done
}

# A setting with a fixed value: piped in, so there's nothing to type.
put_value() { printf '%s' "$2" | pnpm exec wrangler secret put "$1" --name "$WORKER"; }

bold "Tally production setup: $HOST"
echo "Cloudflare Access for $HOST must already exist (Claude sets it up and sends you the team domain and AUD tag)."
echo "Have these ready: your production Plaid client ID and secret, your Jev API key, and a password manager."

step "1. Check you're logged in" \
	"Shows which Cloudflare account wrangler will change. It should be yours." \
	pnpm exec wrangler whoami

step "2. Plaid client ID" \
	"Paste your PRODUCTION Plaid client ID at the prompt. If wrangler asks to create the Worker tally-production, answer yes." \
	pnpm exec wrangler secret put PLAID_CLIENT_ID --name "$WORKER"

step "3. Plaid secret" \
	"Paste your PRODUCTION Plaid secret (not the Sandbox one) at the prompt." \
	pnpm exec wrangler secret put PLAID_SECRET --name "$WORKER"

bold "Before step 4: make the encryption key"
echo "Run this in another terminal and save what it prints in your password manager as \"Tally token encryption key\":"
echo
echo "  $ openssl rand -base64 32"
echo
echo "Keep that copy. If the key is ever lost, every bank has to be linked again."

step "4. Token encryption key" \
	"Paste the key you just saved at the prompt. It encrypts each bank's access token in the database." \
	pnpm exec wrangler secret put TOKEN_ENCRYPTION_KEY --name "$WORKER"

step "5. Jev API key" \
	"Paste your Jev API key at the prompt. It suggests categories for new transactions." \
	pnpm exec wrangler secret put JEV_API_KEY --name "$WORKER"

step "6. Plaid environment" \
	"Sets PLAID_ENV to \"production\". Anything else means Plaid Sandbox (decision 53). Nothing to type." \
	put_value PLAID_ENV production

step "7. Plaid webhook address" \
	"Tells Plaid where to send \"new transactions\" notices. Nothing to type." \
	put_value PLAID_WEBHOOK_URL "https://$HOST/webhooks/plaid"

step "8. Feedback GitHub token" \
	"Paste the fine-grained token for filing Issues in kwilson21/tally-feedback." \
	pnpm exec wrangler secret put FEEDBACK_GITHUB_TOKEN --name "$WORKER"

step "9. Access team domain" \
	"Paste the team domain Claude sent you (it looks like yourname.cloudflareaccess.com)." \
	pnpm exec wrangler secret put ACCESS_TEAM_DOMAIN --name "$WORKER"

step "10. Access AUD tag" \
	"Paste the AUD tag Claude sent you: the long string that identifies Tally's Access application." \
	pnpm exec wrangler secret put ACCESS_AUD --name "$WORKER"

step "11. Build the database tables" \
	"Creates Tally's tables in the empty tally-production database. Safe to repeat: finished migrations are skipped." \
	pnpm exec cf d1 migrations apply "$DATABASE"

# Optional (decision 149): the keys for notifications on a device. Not required to deploy: until they are set, nothing is drawn or sent.
# Each value goes straight to put_value, so the private key is never printed. json_field reads $keys (set by push_keys) on stdin:
# the JSON is never a command-line argument, since every user on the machine can read a command line in the process list.
json_field() {
	printf '%s' "$keys" | node -e 'let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => process.stdout.write(JSON.parse(s)[process.argv[1]]));' "$1"
}
push_keys() {
	local keys public private
	keys=$(node scripts/vapid-keys.mjs) || return 1
	public=$(json_field publicKey) || return 1
	private=$(json_field privateKey) || return 1
	put_value VAPID_PUBLIC_KEY "$public" && put_value VAPID_PRIVATE_KEY "$private"
}

step "12. Notification keys (optional)" \
	"Makes the keys that let each device get a notification, and saves them as two secrets. Setting new keys makes every device turn notifications on again. Answer s to skip." \
	push_keys

step "13. Resend API key (optional)" \
	"Paste your Resend API key to enable Idempotency-Key deduplication for ready emails alongside Cloudflare Email Routing. Answer s to skip." \
	pnpm exec wrangler secret put RESEND_API_KEY --name "$WORKER"

# Deploys only once every setting from steps 2–10 is set and step 11 left nothing to apply,
# so a skipped step can't put Tally live without its sign-in check or its tables.
REQUIRED="PLAID_CLIENT_ID PLAID_SECRET TOKEN_ENCRYPTION_KEY JEV_API_KEY PLAID_ENV PLAID_WEBHOOK_URL FEEDBACK_GITHUB_TOKEN ACCESS_TEAM_DOMAIN ACCESS_AUD"
deploy_when_ready() {
	local secrets migrations sha base release n=2 missing=""
	# The release is named from origin/main, so deploy only a clean checkout of it.
	git fetch -q --tags origin || return 1
	if [ -n "$(git status --porcelain --untracked-files=no)" ] || [ "$(git rev-parse HEAD)" != "$(git rev-parse origin/main)" ]; then
		echo "Not deploying: check out origin/main with no changes first (git switch --detach origin/main). Then run this step again."
		return 1
	fi
	secrets=$(pnpm exec wrangler secret list --name "$WORKER" --format json) || return 1
	for name in $REQUIRED; do
		grep -q "\"$name\"" <<<"$secrets" || missing="$missing $name"
	done
	if [ -n "$missing" ]; then
		echo "Not deploying: these settings aren't set yet:$missing. Run their steps first."
		return 1
	fi
	# cf prints the migrations still to apply as a JSON list, so an empty list means the tables are built.
	migrations=$(pnpm exec cf d1 migrations list "$DATABASE") || return 1
	if [ "$(tr -d '[:space:]' <<<"$migrations")" != "[]" ]; then
		echo "Not deploying: the database tables aren't built yet. Run step 11 first."
		return 1
	fi
	sha=$(git rev-parse --short HEAD) || return 1
	# The first release of a day is vYYYY.MM.DD; later ones that day add .2, .3 (decision 98).
	base="v$(date +%Y.%m.%d)"
	release=$base
	while git rev-parse -q --verify "refs/tags/$release" >/dev/null; do
		release="$base.$n"
		n=$((n + 1))
	done
	echo "This deploy is release $release. Afterwards, tag and publish it as README's Versions and releases section says."
	APP_VERSION="$release $sha" pnpm exec cf deploy --mode "$MODE" --message "$release $sha"
}

step "14. Deploy" \
	"Checks every setting is set, the tables are built and this is a clean checkout of origin/main, then puts Tally live at https://$HOST. The first deploy also creates its DNS record and certificate." \
	deploy_when_ready

bold "Done"
echo "Open https://$HOST: Cloudflare Access should ask you to sign in, then show Home."
echo "Then go to More → Accounts and press Link a bank."

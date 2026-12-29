#!/bin/sh
# Puts INKCOME's hook on the REAL Ink network and opens its empty pool: two transactions.
# It is run by hand. No test and no bot ever calls it.
#
#   ./deploy.sh <account>
#
# <account> is a wallet that Foundry keeps encrypted on this computer. Make a fresh one just for this:
#   cast wallet new inkcome-deployer        (asks for a new password, then prints the wallet's address)
# and send that address about 0.0003 ETH on Ink for gas. The hook has no owner, so this wallet gets no power
# over it, and it never needs more than gas money. Your main wallet's key is not needed anywhere.
# (<account> can also be the path of a keystore file.)
#
# It first only simulates, shows where the hook would go, where its fee goes and what it costs, and asks before
# sending anything.
set -e
cd "$(dirname "$0")"

ACCOUNT=$1
RPC=${INK_RPC:-https://rpc-gel.inkonchain.com}
say() { printf '%s\n' "$*"; }
stop() { say ""; say "Stopped: $*"; exit 1; }

[ -n "$ACCOUNT" ] || stop "name the wallet to deploy from, for example: ./deploy.sh inkcome-deployer"
command -v forge >/dev/null && command -v cast >/dev/null || stop "Foundry is not installed (https://getfoundry.sh)."
[ -d lib/v4-core/src ] || ./setup.sh
if [ -f "$ACCOUNT" ]; then WALLET="--keystore $ACCOUNT"; else WALLET="--account $ACCOUNT"; fi

[ "$(cast chain-id -r "$RPC")" = "57073" ] || stop "$RPC is not the Ink network."

# The addresses the bot expects (src/chain/addresses.ts). The hook's follows from the contract's code alone.
want() { sed -n '/^export const INKCOME_HOOK = {/,/^}/p' ../src/chain/addresses.ts | grep "$1:" | grep -o '0x[0-9a-fA-F]\{40\}'; }
WANT_HOOK=$(want HOOK)
WANT_FUND=$(want FUND)
[ -n "$WANT_HOOK" ] && [ -n "$WANT_FUND" ] || stop "could not read the expected addresses from src/chain/addresses.ts."

has_code() { [ "$(cast code -r "$RPC" "$1")" != "0x" ]; }
if has_code "$WANT_HOOK"; then
  say "The hook is on Ink already:"
  say "  Hook $WANT_HOOK"
  say "The script below only opens the hook's pool if that is still missing."
fi

say "Step 1 of 2: a rehearsal. Nothing is sent. Foundry asks for the wallet's password."
OUT=$(mktemp)
trap 'rm -f "$OUT"' EXIT
# shellcheck disable=SC2086
FOUNDRY_BROADCAST=broadcast/rehearsal forge script script/Deploy.s.sol:Deploy --rpc-url "$RPC" $WALLET | tee "$OUT" | grep -E "Hook:|Fund:|Estimated total gas|Estimated amount required" || true
if ! grep -q "SIMULATION COMPLETE\|Script ran successfully" "$OUT"; then
  cat "$OUT"
  if grep -q "lack of funds" "$OUT"; then stop "the wallet has no ETH on Ink for gas. Send it about 0.0003 ETH and run this again. Nothing was sent."; fi
  stop "the rehearsal failed. Nothing was sent."
fi
# "Script ran successfully" comes before Foundry tries the transactions against the network. Only a cost at the end
# says that this wallet could really send them. (When the hook and its pool are there already, there is nothing to send.)
if ! grep -q "Estimated amount required" "$OUT" && ! { has_code "$WANT_HOOK" && grep -q "Hook:" "$OUT"; }; then
  cat "$OUT"
  stop "the rehearsal could not try the transactions. Most often the wallet has no ETH on Ink for gas: send it about 0.0003 ETH and run this again."
fi

GOT_HOOK=$(grep "Hook:" "$OUT" | grep -o '0x[0-9a-fA-F]\{40\}' | head -1)
GOT_FUND=$(grep "Fund:" "$OUT" | grep -o '0x[0-9a-fA-F]\{40\}' | head -1)
lower() { printf '%s' "$1" | tr 'A-F' 'a-f'; }
[ "$(lower "$GOT_HOOK")" = "$(lower "$WANT_HOOK")" ] ||
  stop "the hook would go to $GOT_HOOK, but the bot expects $WANT_HOOK. The contract's code changed since the bot was tested: nothing was sent."
[ "$(lower "$GOT_FUND")" = "$(lower "$WANT_FUND")" ] ||
  stop "the hook would pay its fee to $GOT_FUND, but the bot expects the dip fund's wallet $WANT_FUND: nothing was sent."

say ""
say "The hook's address matches what the bot expects."
say "Its fee (0.2% of each swap through it) goes to this wallet, for good:"
say "  $GOT_FUND"
say "Compare it with the wallet on the dip fund's screen in the bot (/dipfund). If it is not the same, stop here."
say "This can't be undone: the hook stays on Ink, and where its fee goes can never be changed."
printf 'Step 2 of 2: type "deploy" to send the transactions to the real Ink network, anything else to stop: '
read -r ANSWER
[ "$ANSWER" = "deploy" ] || stop "nothing was sent."

# shellcheck disable=SC2086
forge script script/Deploy.s.sol:Deploy --rpc-url "$RPC" $WALLET --broadcast

# The RPC can be a moment behind the transactions it has just accepted.
TRIES=0
until has_code "$WANT_HOOK" || [ "$TRIES" -ge 10 ]; do TRIES=$((TRIES + 1)); sleep 3; done
has_code "$WANT_HOOK" || stop "the transactions were sent, but the hook is not at the expected address yet. Wait a minute and run: npm run verify:contracts"
say ""
say "Done. INKCOME's hook is on Ink:"
say "  Hook $WANT_HOOK"
say "Next, from the project folder: npm run verify:contracts   (the lines about INKCOME's hook must say OK)"

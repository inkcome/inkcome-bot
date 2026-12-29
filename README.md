# INKCOME

A Telegram bot for [Ink](https://inkonchain.com), Kraken's L2 (chain 57073). Each user gets their own wallet on Ink, and the bot does on-chain work with it, on settings the user picks.

- **Airdrop farming:** supplies ETH and USDC to Tydro and claims its rewards, sends a daily GM, and makes small swaps on Uniswap V3 and Velodrome.
- **Yield farming (💧):** puts ETH into Aero's ETH/USDT0 pool to earn swap fees, and moves the price range when ETH leaves it. Optional price protection (🛡) opens a short position on Nado against a fall in ETH.
- **Dip funds (📉):** buys an Ink coin when its price falls far enough under its average, and sells each purchase after a rise. Users set the numbers themselves, including a crash stop and an optional stop-loss.

Bots: [@inkfarm_helper_bot](https://t.me/inkfarm_helper_bot) (everything) and [@inkcome_mm_bot](https://t.me/inkcome_mm_bot) (dip funds only). Both share the same wallets and funds. Any other bot that uses this name or code is not ours.

## Read this first

- **No airdrop is guaranteed.** Ink hasn't published its rules and says it will filter out sybil farming.
- **You can lose money.** Coins can fall and never recover, swaps cost fees, and DeFi contracts can have bugs.
- Nothing here is financial advice. INKCOME is independent and not affiliated with Kraken, the Ink Foundation or any of the apps it uses.

## Your wallet

Your wallet is created through [Privy](https://privy.io) when you send `/start`. You can withdraw at any time, or export your private key and use the wallet in MetaMask or Rabby.

Everything the bot does on-chain can be checked on the [explorer](https://explorer.inkonchain.com).

## Fees

The defaults in this code:

| What | Fee |
|---|---|
| Airdrop farming swaps | 0.1% of the swap |
| Swaps through INKCOME's hook | 0.2%, instead of the 0.1% |
| Yield farming | 10% of the fees the position earns, never of the deposit |
| Dip funds | 0.5% of each purchase and sale |
| Tydro supply, daily GM, withdrawals | none (network gas only) |

Whoever invited a user gets 30% of that user's platform fees. There is no referral share on swaps through the hook.

## INKCOME's own fund and hook

$INKCOME is the project's own coin, and the project runs a dip fund that buys and sells it by the same kind of rule users get. The rule is shown in the bot, and every trade can be seen on-chain:

| | Address on Ink |
|---|---|
| $INKCOME | `0x1cAE066C0da5CB20f6EFE62fD6B36991d5985858` |
| INKCOME's dip fund | `0x296629Ef20ea73B925B088F72dc16CbCc48E93fC` |
| INKCOME's hook | `0x851637119b9511f36a3499506b2bfC21CaAe8888` |

The hook ([hook/src/InkcomeHook.sol](hook/src/InkcomeHook.sol)) is a Uniswap v4 hook. It passes ETH/USDT0 swaps on to a deeper pool and pays 0.2% of each to the dip fund. It has no owner and no settings, and can't be upgraded. **It has not been audited**, so one swap is limited to 0.1 ETH. The bot uses it only when the user gets at least as much as on the usual route.

The dip fund is an ordinary wallet, not a contract. None of this is a promise about the price of $INKCOME.

## Try it yourself

You need Node 24 or newer, a bot token from [@BotFather](https://t.me/BotFather) and an app from [dashboard.privy.io](https://dashboard.privy.io).

```sh
npm install
cp .env.example .env       # fill in TELEGRAM_BOT_TOKEN, PRIVY_APP_ID and PRIVY_APP_SECRET
npm run setup:privy        # creates the bot's key and writes it into .env
npm run verify:contracts   # checks every contract address against live Ink
npm start                  # DRY_RUN=true in .env: simulates everything, sends nothing
```

Set `DRY_RUN=false` for real transactions. All settings are explained in [.env.example](.env.example).

**Keep `.env` private and backed up.** It holds your bot's keys. Run only one copy of the bot per Telegram token.

The bot keeps its records in one SQLite file (`DATABASE_PATH`). It must be on storage that survives restarts. `Dockerfile` and `railway.json` are there for hosting it on Railway.

## Tests

```sh
npm run typecheck
npm run test:all
```

`test:all` sends nothing to the real network. Most of it runs real transactions against the real contracts on a local copy of Ink, which needs [Foundry](https://getfoundry.sh) (`anvil` and `forge`). Without it, those checks are skipped. The tests load the settings, so they need a `.env`. Any text will do for the Telegram and Privy values, except for the Privy check: that one needs real keys, creates a wallet in that Privy app, and fails without them.

`npm run test:bot` runs the whole bot on a local copy of Ink with fake ETH, as a separate Telegram bot. It takes its keys from `.env.test` (see [.env.test.example](.env.test.example)) and refuses to start with any key from `.env`.

## Where things are

```
src/bot.ts, src/dip-bot.ts   the two Telegram bots; the *-screens.ts files are their screens
src/scheduler.ts             farming rounds; the *-watcher.ts files look after deposits, positions and funds
src/farm/                    strategy, transactions, fees, yield farming, price protection, dip funds
src/privy/                   creating wallets and signing
src/chain/                   addresses, ABIs, prices, rewards
src/nado/                    requests to Nado
src/db.ts                    records (SQLite)
hook/                        INKCOME's hook (Solidity) and its tests
scripts/                     setup and tests
```

## Security and license

Found a security problem? Please don't open a public issue: see [SECURITY.md](SECURITY.md).

The code is public so that anyone can check how the bot works. You may read it, and run it yourself to test it. It is not open source: please ask before you use it for anything else. The hook in [hook/](hook) is the exception, it is under the [MIT License](hook/LICENSE).

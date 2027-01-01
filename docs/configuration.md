# Configuration

Everything is chosen in the page; there are no settings files.

## Networks

| Option | RPC |
|---|---|
| Testnet | `https://soroban-testnet.stellar.org` (SDF, allows browser requests) |
| Custom RPC URL | any Stellar RPC endpoint over `https://` (`http://` only for `localhost`) |

The last custom RPC URL that returned a build is remembered in this browser (`localStorage`, key `sorograft.customRpc`) and prefilled the next time you pick **Custom RPC URL** on either side. Nothing else is stored, and nothing is sent anywhere. If the browser blocks storage the page works the same, it just won't remember.

Each RPC call gives up after 15 seconds with "the RPC did not answer within 15 s". A rate-limited or overloaded server (429, 502, 503, 504) gets one retry first.

There is no default mainnet RPC: the SDF does not run a public mainnet RPC. Pick a provider from the [Stellar RPC providers list](https://developers.stellar.org/docs/data/apis/rpc/providers) and paste its URL. The server must allow cross-origin requests (`Access-Control-Allow-Origin`), or the browser blocks the call. The page then says it could not reach the server.

## What is sent where

- **Files you drop** are read in the page and never uploaded.
- **Contract IDs** are sent to the RPC you selected, as two `getLedgerEntries` calls: first the contract instance, then its code. Nothing else is sent, and nothing goes to sorograft.

## Deep links

`#example=safe` and `#example=breaking` load the example vault contracts and show the report, which is useful for docs and demos.

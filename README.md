# Alpha Bidding

A bridge bidding system that a neural network taught itself.

**Live page:** https://www.janbetley.net/alpha-bidding-app/

Enter two hands (North and South, opponents silent, nobody vulnerable) and see how the network bids them.

- **Two networks**, both the same size (4.8M parameters) and trained by self-play for 1,000,000 steps: *Natural start* first imitated a simple rule-based natural bidder, *Polish Club start* first imitated a Polish Club bot.
- **Network / Network + search**: the network's own first choices, or the same with a search that revises calls from the fifth call on.
- **Click any call** to see the network's alternatives, what the call shows (example hands from 16.8 million deals bid by the same network) and, in search mode, the value of each candidate.
- **How good is the contract?** An estimate of the final contract's expected score and of the best contract, from a network that predicts the distribution of tricks.

Everything runs in your browser: this repository is the complete static site (networks as ONNX files, run with onnxruntime-web; no server). A first visit downloads about 46 MB.

## Licence

The site's own code and data: see `LICENSE`. Bundled third-party software: `THIRD-PARTY-NOTICES.md`.

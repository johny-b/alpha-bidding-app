// Names and texts shown on the page — edit them here (nothing else needs to change). The networks' labels, one-line
// descriptions and the text under the network switch are in model/networks.json.
// Plain text only (no HTML). Author and source-code links are shown in the footer only when set.
window.SITE_CONFIG = {
  title: "Alpha Bidding", // browser tab and page header
  tagline: "A bridge bidding system that a neural network taught itself",
  // header line; {deals} = the selected network's number of example deals, {label} = its label (model/networks.json)
  networkLine: "Network: 4.8M parameters, trained by self-play · {deals} example deals",
  networkSwitch: "Network", // label of the network switch (the networks' labels and descriptions: model/networks.json)
  modes: {
    plain: "Network", // mode switch: the network's own first choices
    search: "Network + search", // mode switch: first choices revised by the search
    alone: "the network alone", // how sentences refer to the first mode ("Same auction as the network alone.")
  },
  authorName: "", // e.g. "Jane Doe"
  authorUrl: "", // e.g. "https://example.org" (used only together with authorName)
  sourceUrl: "https://github.com/johny-b/alpha-bidding-minimal", // adds a "Source code" link
};

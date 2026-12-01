### Security

- react-router and react-router-dom 7.18.3 → 7.18.7, within `^7.18.3`; no package.json change
  (GHSA-2rq8-3rm6-2w8f and GHSA-qhgm-jj2j-75wj, high; GHSA-mjj8-rxh9-q8f5, medium). The router
  ships in the web client, but all three advisories are in server rendering, the turbo-stream
  decoder and RSC redirects. This client-only app routes with `BrowserRouter` and `<Routes>`, so
  none of them could be reached.

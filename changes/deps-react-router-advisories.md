### Security

- The test environment is patched for the advisories `npm audit` reports in react-router 7.18.3
  (GHSA-2rq8-3rm6-2w8f, GHSA-qhgm-jj2j-75wj, GHSA-mjj8-rxh9-q8f5). The lockfile now resolves
  react-router and react-router-dom to 7.18.7, within `^7.18.3`; no package.json change. The app is a
  client-only SPA in declarative mode (`BrowserRouter`, `<Routes>`, no loaders, actions, SSR or
  turbo-stream), so none of the three code paths is reachable here; the bump clears the red audit
  check that blocked every merge.

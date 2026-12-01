import { useEffect, useState } from "react";

// useFontsVersion changes whenever the document's web fonts finish
// loading, so text measured before then (in a fallback font) is measured
// again in the real one. Without a FontFaceSet (jsdom, old browsers) it
// never changes.
export function useFontsVersion(): number {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const fonts = typeof document !== "undefined" ? (document as Document & { fonts?: FontFaceSet }).fonts : undefined;
    if (!fonts) return;
    let live = true;
    const bump = () => {
      if (live) setVersion((v) => v + 1);
    };
    fonts.ready.then(bump, () => {});
    fonts.addEventListener?.("loadingdone", bump);
    return () => {
      live = false;
      fonts.removeEventListener?.("loadingdone", bump);
    };
  }, []);
  return version;
}

// Preserve previously shared homepage deep links as content moves to Engineering.
const engineeringAnchors = new Set(["services","government","security","pilot","assessment","security-assessment","delivery","work","contact"]);
function routeLegacyHash() {
  const anchor = location.hash.slice(1);
  if (engineeringAnchors.has(anchor)) location.replace(new URL("engineering/#" + anchor, location.href));
}
routeLegacyHash();
window.addEventListener("hashchange", routeLegacyHash);

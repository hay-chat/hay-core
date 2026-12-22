/**
 * Hay.chat widget loader for Nuvemshop / Tiendanube storefronts.
 *
 * This file is uploaded by hand as a version of the "Hay.chat widget" script in
 * the Nuvemshop Partner Portal (app → Scripts); nothing in the build ships it.
 * Nuvemshop serves it from its own CDN and appends the params the plugin set for
 * the store (see ../src/storefront-widget.ts):
 *
 *   .../hay-chat/widget/1.js?versionId=...&store=1234&hayOrg=<org id>&hayUrl=<https origin>
 *
 * It only tells the widget which organization it belongs to and loads the widget
 * from Hay. No dependency on the theme or on jQuery, as Nuvemshop requires.
 */
(function () {
  "use strict";

  if (window.__hayNuvemshopLoader) return;
  window.__hayNuvemshopLoader = true;

  // Scripts loaded on first interaction are injected, so document.currentScript
  // is not reliable: find our own tag by the param only we use.
  var params = null;
  var scripts = document.getElementsByTagName("script");
  for (var i = 0; i < scripts.length; i++) {
    var src = scripts[i].src;
    if (!src || src.indexOf("hayOrg=") === -1) continue;
    try {
      params = new URL(src).searchParams;
      break;
    } catch (e) {
      // Not a URL we can read; keep looking.
    }
  }
  if (!params) return;

  var organizationId = params.get("hayOrg") || "";
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(organizationId)) return;

  var base;
  try {
    base = new URL(params.get("hayUrl") || "");
  } catch (e) {
    return;
  }
  if (base.protocol !== "https:") return;

  window.HayChat = window.HayChat || {};
  // A merchant who already pasted the snippet into the theme keeps that one.
  if (window.HayChat.config) return;
  window.HayChat.config = { organizationId: organizationId, baseUrl: base.origin };

  var widget = document.createElement("script");
  widget.src = base.origin + "/v1/webchat/widget.js";
  widget.async = true;
  document.head.appendChild(widget);
})();

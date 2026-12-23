package app.mdcompanion;

import java.net.URI;
import java.net.URISyntaxException;

/** Only the packaged entry page may host a native bridge. */
final class AssetPolicy {
    private static final String HOST = "appassets.androidplatform.net";
    static final String ORIGIN = "https://" + HOST;
    static final String CSP = "default-src 'self'; script-src 'self' blob: 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; "
        + "img-src 'self' blob: data:; connect-src 'self' blob:; worker-src 'self' blob:; "
        + "media-src 'self' blob:; object-src 'none'; frame-src 'none'; frame-ancestors 'none'; "
        + "base-uri 'none'; form-action 'none'";

    static boolean accepts(String address, boolean document) {
        if (address == null) return false;
        try {
            URI uri = new URI(address);
            String authority = uri.getRawAuthority();
            if (!"https".equalsIgnoreCase(uri.getScheme())
                    || !(HOST.equalsIgnoreCase(authority) || (HOST + ":443").equalsIgnoreCase(authority))) return false;
            String path = uri.getRawPath();
            if ("/".equals(path) || "/index.html".equals(path)) return true;
            // All bundled filenames are literal. Launch IDs and save keys live in the query.
            return !document && path != null && path.startsWith("/") && !path.contains("//")
                && !path.contains("%") && !path.contains("..") && !path.contains("/./");
        } catch (URISyntaxException invalid) {
            return false;
        }
    }
}

"""All local mocks in one process and one log: fake DGePay (:18080) and S3 (:18090) from the API's e2e suite, the checkout
page (:18081) and the media server (:18091). Started by dev.ps1; Ctrl+C stops them all. Usage: python mocks.py"""
import os, sys, tempfile, threading, time
from functools import partial
from http.server import ThreadingHTTPServer

sys.dont_write_bytecode = True  # importing from the submodule must not leave files in it
here = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [here, os.path.join(here, "..", "dg-tms-api", "src", "test", "e2e")]
uploads = os.environ.setdefault("UPLOAD_DIR", os.path.join(tempfile.gettempdir(), "ditf-mock-uploads"))
os.makedirs(uploads, exist_ok=True)

import mock_checkout, mock_dgepay, mock_media


def serve(name, port, handler, factory=None):
    # replaces the e2e mock's silent log_message, so every request shows up
    handler.log_message = lambda self, fmt, *a: print(f"{time.strftime('%H:%M:%S')} {name:<8} {fmt % a}", flush=True)
    server = ThreadingHTTPServer(("127.0.0.1", port), factory or handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    print(f"{name:<8} http://127.0.0.1:{port}", flush=True)


serve("dgepay", 18080, mock_dgepay.H)
serve("s3", 18090, mock_dgepay.S3)
serve("checkout", 18081, mock_checkout.H)
serve("media", 18091, mock_media.H, partial(mock_media.H, directory=uploads))
print("Mocks ready, requests are logged below. Ctrl+C stops them.", flush=True)
try:
    while True:
        time.sleep(1)
except KeyboardInterrupt:
    pass

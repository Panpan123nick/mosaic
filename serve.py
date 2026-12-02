"""Local dev server for the Mosaic app.

Serves only this folder, and tells the browser to re-check every file on each
load, so a normal refresh always shows your latest edits.

    python3 serve.py          # http://localhost:8000
    python3 serve.py 8001     # another port
"""
import functools
import http.server
import os
import sys


class NoCacheHandler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header('Cache-Control', 'no-cache')
        super().end_headers()


port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
here = os.path.dirname(os.path.abspath(__file__))
handler = functools.partial(NoCacheHandler, directory=here)
print(f'Serving Mosaic at http://localhost:{port}/  (Ctrl+C to stop)')
http.server.ThreadingHTTPServer(('0.0.0.0', port), handler).serve_forever()

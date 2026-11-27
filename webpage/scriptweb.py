#run this to start webpage

import functools
import http.server
import socketserver

PORT = 8000
Handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=".")

with socketserver.TCPServer(("", PORT), Handler) as httpd:
    print(f"Dashboard running at: http://localhost:{PORT}")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nServer stopped.")
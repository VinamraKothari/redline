#!/usr/bin/env python3
"""
Fixture site for the end-to-end tests. Standard library only.

Serves this directory exactly like `python3 -m http.server <port>` does (same
root, same directory listings, same content types), so every static fixture
keeps working — and adds a small site behind a login, the way real sites
build them:

  GET  /account        302 → /login?next=/account without a session, else
                       200 "Welcome back, Priya"
  GET  /login          classic <form method="post"> (email + password); sets a
                       csrf cookie the POST must echo
  POST /login          password "secret" → fx_session cookie + 302 /account;
                       anything else → 401 with the form and "Wrong password"
  GET  /login-js       the same login as a script-driven form: preventDefault,
                       fetch("/api/login") and then
                       window.location.href = "<absolute>/account" — what
                       NextAuth does
  POST /api/login      JSON {email, password} → sets the cookie, answers {url}
  GET  /forbidden      403 with a bare HTML body (no login form)
  GET  /whoami         {"session": true|false} — what the server sees
  GET  /headers        {"headers": {...}} — the request headers as received
  GET  /prevent-default-form
                       a form whose page handler calls preventDefault() and
                       never submits — the bridge must leave it alone
  GET  /account/overview
                       a page under a prefix Redline also uses (no login): an
                       <img>, a CSS-masked icon and a stylesheet, both in the
                       HTML and added by script with root-relative URLs, plus
                       a /_next/static chunk in the HTML and one loaded later —
                       the way a hydrated Next.js page has them
  GET  /pricing        the images and icons, at exactly one of Redline's own
                       routes; with ?self=1 the page moves its address onto
                       /pricing with history.replaceState (what Next.js does
                       when it restores its canonical URL)
  GET  /account/style.css, /account/js-style.css, /images/pic.png,
  GET  /images/ui/icon.svg, /_next/static/chunks/fixture-{main,lazy}.js
                       the assets those pages use

"Fixture House", a small shop for Auto pages (clean paths, no .html), each
page titled "<Page> | Fixture House" with og:site_name "Fixture House" and
the same mega menu:

  GET  /               the home page (instead of http.server's listing of
                       this directory — nothing used it); "/?anything" too
  GET  /shop, /shop/rings/gold-ring, /shop/rings/silver-ring,
       /education/diamonds, /diamonds, /diamonds/round, /about,
       /about/team, /p/12345,
       /shop/cart-demo (a cart drawer a button opens, a card with a CSS
       hover state — for saved states, ⇧P)
  GET  /old-shop       302 → /shop (an address that moved)
  GET  /boot           a page whose router moves its address to
                       /collections/all on boot (history.replaceState, 300 ms
                       after load); /collections/all is a page too
  The menu also links to http://127.0.0.1:<port>/ — the same server under
  another host name, i.e. another website as far as Redline is concerned.

Single-page apps for Auto pages' following:

  GET  /app, /app/orders, /app/orders/7
                       one document whatever the route: buttons move between
                       the routes with history.pushState (Back works with
                       popstate), and the title follows 100 ms after each
                       change ("Orders | Fixture App"); the "Acme Orders"
                       header stays the same element on every route
  GET  /hash           routes #/a and #/b (hash links), title per route
  GET  /store, /store/rings
                       a shop whose theme hides a mini-login form (with a
                       password field) in every page's header
  GET  /checkout       a long checkout page with a "create an account"
                       password field far below the fold
  GET  /members/orders, /members/settings
                       a client-side guard: 150 ms after load the page moves
                       its address to /login with history.replaceState and
                       shows a sign-in form (what a single-page app's auth
                       guard does)

Usage: python3 server.py [port]   (default 3999)
"""
import json
import secrets
import struct
import sys
import zlib
from http import HTTPStatus
from http.cookies import SimpleCookie
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

PASSWORD = "secret"
SESSION_COOKIE = "fx_session"
CSRF_COOKIE = "fx_csrf"

PAGE = """<!doctype html><html lang="en"><head><meta charset="utf-8"><title>{title}</title>
<style>body{{font:16px/1.5 system-ui,sans-serif;margin:0;padding:48px;color:#1c1b18}}
form{{display:grid;gap:12px;max-width:320px}}label{{display:grid;gap:4px;font-size:13px}}
input{{font:inherit;padding:8px 10px;border:1px solid #c9c5bb;border-radius:6px}}
button{{font:inherit;padding:9px 14px;border:0;border-radius:6px;background:#1c1b18;color:#fff}}
.err{{color:#c0392b;font-weight:600}}</style></head><body>{body}</body></html>"""


def solid_png(w, h, rgb):
    """A w×h PNG in one colour (stdlib only)."""
    row = b"\x00" + bytes(rgb) * w
    chunk = lambda kind, data: struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(row * h)) + chunk(b"IEND", b"")


PIC_PNG = solid_png(48, 32, (37, 99, 235))
ICON_SVG = b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><circle cx="10" cy="10" r="9"/></svg>'
ACCOUNT_CSS = b"h1{color:rgb(5, 120, 85)}.css-bg{width:48px;height:32px;background:url(/images/pic.png)}"
ACCOUNT_JS_CSS = b".js-bg{width:48px;height:32px;background:url(/images/pic.png)}"
MASK = "center / contain no-repeat"


def asset_page(heading, self_path=None, next_app=False):
    """Product image, mask icon and stylesheet: once in the HTML, once added by script."""
    move = f'history.replaceState(null, "", "{self_path}");' if self_path else ""
    return (
        '<link rel="stylesheet" href="/account/style.css">'
        "<style>.icon{display:inline-block;width:20px;height:20px;background:#000}</style>"
        f"<h1>{heading}</h1>"
        '<p><img id="static-img" src="/images/pic.png" alt="Static product" width="48" height="32"> '
        f'<span id="static-icon" class="icon" style="mask: url(\'/images/ui/icon.svg\') {MASK}"></span></p>'
        '<div id="static-bg" class="css-bg"></div>'
        '<div id="app"></div>'
        + ('<script src="/_next/static/chunks/fixture-main.js"></script>' if next_app else "")
        + "<script>"
        f"{move}"
        'const app = document.getElementById("app");'
        'const img = document.createElement("img"); img.id = "js-img"; img.alt = "Sample diamond"; img.width = 48; img.height = 32; img.src = "/images/pic.png"; app.append(img);'
        'const icon = document.createElement("span"); icon.id = "js-icon"; icon.className = "icon";'
        f' icon.style.mask = \'url("/images/ui/icon.svg") {MASK}\'; app.append(icon);'
        + (
            # what a framework loads after start-up: a stylesheet under /account/… and a lazy chunk
            'const link = document.createElement("link"); link.rel = "stylesheet"; link.href = "/account/js-style.css"; document.head.append(link);'
            'const bg = document.createElement("div"); bg.id = "js-bg"; bg.className = "js-bg"; app.append(bg);'
            'const s = document.createElement("script"); s.src = "/_next/static/chunks/fixture-lazy.js"; document.head.append(s);'
            if next_app
            else ""
        )
        + "</script>"
    )


HOUSE = "Fixture House"
# path → (page name, heading, body)
HOUSE_PAGES = {
    "/": (None, "Fine jewellery, made to last", "<p>Rings, necklaces and the stories behind the stones.</p>"),
    "/shop": ("Shop", "Shop", "<p>Everything we make, by collection.</p>"),
    "/shop/rings/gold-ring": ("Gold Ring", "Gold ring", '<p class="price">€ 420</p><p>18k yellow gold, hand-finished.</p><button type="button">Add to bag</button>'),
    "/shop/rings/silver-ring": ("Silver Ring", "Silver ring", '<p class="price">€ 120</p><p>Sterling silver, brushed.</p><button type="button">Add to bag</button>'),
    "/education/diamonds": ("Diamonds", "Diamonds", "<p>Cut, colour, clarity and carat, explained.</p>"),
    # copy or move between projects: a listing at the top level, and a section page below it
    "/diamonds": ("Diamond Listing Page", "All diamonds", '<p class="lead">Every stone we have, graded and photographed.</p>'),
    "/diamonds/round": ("Round", "Round diamonds", "<p>The classic brilliant cut.</p>"),
    "/about": ("About", "About us", '<p>A family workshop since 1921.</p><p><a id="team-new-tab" href="/about/team" target="_blank">Meet the team</a></p>'),
    "/about/team": ("Team", "Our team", "<p>Twelve goldsmiths and one very patient bookkeeper.</p>"),
    "/p/12345": ("Order 12345", "Order 12345", "<p>Thank you — your order is on its way.</p>"),
    # saved states (tabs): a drawer a button opens, a card with a CSS hover state
    "/shop/cart-demo": (
        "Cart demo",
        "Cart demo",
        "<style>"
        ".product-card{display:block;width:240px;padding:16px;margin:24px 0;border:2px solid #e3e0d8;border-radius:10px;color:inherit;text-decoration:none}"
        ".product-card .quick{display:none;margin-top:8px;color:#b4232a;font-weight:600}"
        ".product-card:hover{border-color:#b4232a;background:#fbeeee}.product-card:hover .quick{display:block}"
        ".cart-drawer{position:fixed;top:0;right:0;bottom:0;width:320px;padding:24px;background:#fff;box-shadow:-8px 0 24px rgba(0,0,0,.18);display:none}"
        ".cart-drawer.open{display:block}"
        "</style>"
        '<button id="open-cart" type="button">Open cart</button>'
        '<a class="product-card" id="gold-card" href="/shop/rings/gold-ring" aria-label="Gold ring card"><strong>Gold ring</strong><br>€ 420<span class="quick">Quick view</span></a>'
        '<div class="cart-drawer" id="cart" role="dialog" aria-label="Cart"><h2>Your cart</h2><p>Gold ring — € 420</p>'
        '<button id="close-cart" type="button">Close</button> <a id="cart-checkout" href="/shop">Keep shopping</a></div>'
        "<script>"
        'document.getElementById("open-cart").onclick=function(){document.getElementById("cart").classList.add("open")};'
        'document.getElementById("close-cart").onclick=function(){document.getElementById("cart").classList.remove("open")};'
        "</script>",
    ),
}


APP_PAGE = """<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Fixture App</title>
<meta property="og:site_name" content="Fixture App">
<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;color:#1c1b18}header{padding:16px 48px;border-bottom:1px solid #e3e0d8}
nav{display:flex;gap:12px;padding:12px 48px}main{padding:32px 48px}button{font:inherit;padding:6px 12px}</style></head><body>
<header><p id="brand">Acme Orders keeps every order in one place.</p></header>
<nav><button id="go-home" type="button">Dashboard</button><button id="go-orders" type="button">Orders</button><button id="go-order7" type="button">Order 7</button></nav>
<main><h1 id="view"></h1><p id="body"></p></main>
<script>
  var routes = {
    "/app": ["Dashboard", "Everything at a glance."],
    "/app/orders": ["Orders", "All orders, newest first."],
    "/app/orders/7": ["Order 7", "Two gold rings, shipped Tuesday."]
  };
  function render() {
    var r = routes[location.pathname.replace(/\/$/, "")] || ["Not found", ""];
    document.getElementById("view").textContent = r[0];
    document.getElementById("body").textContent = r[1];
    // like a client router: the title follows a moment later
    setTimeout(function () { document.title = r[0] + " | Fixture App"; }, 100);
  }
  function go(path) { history.pushState({}, "", path); render(); }
  document.getElementById("go-home").onclick = function () { go("/app"); };
  document.getElementById("go-orders").onclick = function () { go("/app/orders"); };
  document.getElementById("go-order7").onclick = function () { go("/app/orders/7"); };
  window.addEventListener("popstate", render);
  render();
</script></body></html>"""

HASH_PAGE = """<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Hash app</title>
<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;padding:48px;color:#1c1b18}</style></head><body>
<nav><a id="to-a" href="#/a">Screen A</a> · <a id="to-b" href="#/b">Screen B</a></nav><h1 id="view">Start</h1>
<script>
  function render() {
    var r = location.hash.replace(/^#!?/, "") || "/";
    var name = r === "/a" ? "Screen A" : r === "/b" ? "Screen B" : "Start";
    document.getElementById("view").textContent = name;
    document.title = name + " | Hash app";
  }
  window.addEventListener("hashchange", render);
  render();
</script></body></html>"""

GUARD_PAGE = """<!doctype html><html lang="en"><head><meta charset="utf-8"><title>{name} | Members</title></head>
<body style="font:16px/1.5 system-ui,sans-serif;margin:0;padding:48px"><h1>{name}</h1><p>Only for members.</p>
<script>setTimeout(function () {{
  history.replaceState(null, "", "/login");
  document.querySelector("h1").textContent = "Sign in";
  document.title = "Sign in | Members";
  document.body.insertAdjacentHTML("beforeend", '<form><input name="email"><input type="password" name="password"></form>');
}}, 150);</script></body></html>"""

STORE_PAGE = """<!doctype html><html lang="en"><head><meta charset="utf-8"><title>{name} | Store</title></head>
<body style="font:16px/1.5 system-ui,sans-serif;margin:0">
<header style="padding:16px 48px"><a href="/store">Store</a> <a id="to-rings" href="/store/rings">Rings</a>
<div class="mini-login" style="display:none"><form><input name="email"><input type="password" name="password"><button>Log in</button></form></div></header>
<main style="padding:48px"><h1>{name}</h1><p>Products, by collection.</p><form><input name="q" placeholder="Search"></form></main></body></html>"""

CHECKOUT_PAGE = """<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Checkout | Store</title></head>
<body style="font:16px/1.5 system-ui,sans-serif;margin:0;padding:48px"><h1>Checkout</h1>
<form><label>Address <input name="address"></label><div style="height:1400px">Your order</div>
<label>Create an account (optional) <input type="password" name="password"></label><button>Pay</button></form></body></html>"""

BOOT_PAGE = """<!doctype html><html lang="en"><head><meta charset="utf-8"><title>All jewellery | Fixture House</title>
<meta property="og:site_name" content="Fixture House"></head><body style="font:16px/1.5 system-ui,sans-serif;margin:0;padding:48px">
<h1>All jewellery</h1><p>Rings, necklaces and earrings — the listing a shop shows on this page.</p>
<script>setTimeout(function () { history.replaceState(null, "", "/collections/all"); }, 300);</script>
</body></html>"""


def house_page(path, port):
    """A page of the Fixture House shop: head with og:site_name, the mega menu, the content."""
    name, heading, body = HOUSE_PAGES[path]
    title = f"{name} | {HOUSE}" if name else HOUSE
    menu = (
        '<nav class="mega"><a class="brand" href="/">Fixture House</a><ul>'
        '<li class="has-panel"><a href="/shop">Shop</a><div class="panel">'
        '<div><h4>Rings</h4><a href="/shop/rings/gold-ring">Gold ring</a><a href="/shop/rings/silver-ring">Silver ring</a></div>'
        '<div><h4>Learn</h4><a href="/education/diamonds">Diamonds</a></div>'
        '<div><h4>More</h4><a href="/old-shop">The old shop</a><a href="/p/12345">Your order</a></div>'
        "</div></li>"
        '<li><a href="/education/diamonds">Education</a></li>'
        '<li class="has-panel"><a href="/about">About</a><div class="panel"><div><a href="/about/team">Team</a></div></div></li>'
        f'<li><a id="other-site" href="http://127.0.0.1:{port}/">Our other site</a></li>'
        "</ul></nav>"
    )
    style = (
        "<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;color:#1c1b18}"
        ".mega{display:flex;gap:32px;align-items:center;padding:16px 48px;border-bottom:1px solid #e3e0d8}"
        ".mega ul{display:flex;gap:24px;list-style:none;margin:0;padding:0}.mega a{color:inherit;text-decoration:none}"
        ".brand{font-weight:700}.has-panel{position:relative}"
        ".panel{display:none;position:absolute;left:0;top:100%;gap:32px;padding:16px 24px;background:#fff;box-shadow:0 8px 24px rgba(0,0,0,.12)}"
        ".has-panel:hover .panel,.has-panel:focus-within .panel{display:flex}.panel div{display:grid;gap:6px;min-width:120px}"
        ".panel h4{margin:0;font-size:12px;text-transform:uppercase;color:#9a958a}main{padding:48px}</style>"
    )
    return (
        '<!doctype html><html lang="en"><head><meta charset="utf-8">'
        f"<title>{title}</title>"
        f'<meta property="og:site_name" content="{HOUSE}">'
        f"{style}</head><body>{menu}<main><h1>{heading}</h1>{body}</main></body></html>"
    )


def login_form(action, error="", js=False, csrf=None):
    err = f'<p class="err" data-testid="login-error">{error}</p>' if error else ""
    attrs = "" if js else f'method="post" action="{action}"'
    hidden = f'<input type="hidden" name="csrf" value="{csrf}">' if csrf else ""
    return (
        f"<h1>Sign in</h1>{err}"
        f'<form id="login" {attrs}>{hidden}'
        '<label>E-mail <input name="email" type="email" value="priya@example.test"></label>'
        '<label>Password <input name="password" type="password"></label>'
        '<button type="submit">Sign in</button></form>'
    )


class Handler(SimpleHTTPRequestHandler):
    """Static files as http.server serves them; a few dynamic routes on top."""

    server_version = "RedlineFixture/1"

    # ── helpers ───────────────────────────────────────────────────────────
    def cookies(self):
        c = SimpleCookie()
        c.load(self.headers.get("Cookie", ""))
        return {k: v.value for k, v in c.items()}

    def signed_in(self):
        return self.cookies().get(SESSION_COOKIE) == "ok"

    def send_page(self, status, body, title="Fixture", extra_headers=()):
        data = PAGE.format(title=title, body=body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        for k, v in extra_headers:
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def send_json(self, status, obj, extra_headers=()):
        data = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        for k, v in extra_headers:
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def send_bytes(self, data, content_type):
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def redirect(self, location, extra_headers=()):
        self.send_response(HTTPStatus.FOUND)
        self.send_header("Location", location)
        self.send_header("Content-Length", "0")
        for k, v in extra_headers:
            self.send_header(k, v)
        self.end_headers()

    def body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n) if n else b""

    def absolute(self, path):
        # the Host the client used, so the JS login redirects to an absolute URL on this origin
        return f"http://{self.headers.get('Host') or 'localhost:3999'}{path}"

    def csrf_cookie(self):
        token = secrets.token_hex(8)
        return token, (f"{CSRF_COOKIE}={token}; Path=/; SameSite=Lax")

    @staticmethod
    def session_cookie():
        return f"{SESSION_COOKIE}=ok; Path=/; HttpOnly"

    # ── routes ────────────────────────────────────────────────────────────
    def do_GET(self):
        path = urlsplit(self.path).path
        if path in HOUSE_PAGES:
            given = (self.headers.get("Host") or "").rpartition(":")[2]
            port = given if given.isdigit() else str(self.server.server_address[1])
            data = house_page(path, port).encode()
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)
            return
        if path == "/old-shop":
            return self.redirect("/shop")
        if path.rstrip("/") in ("/app", "/app/orders", "/app/orders/7"):
            return self.send_bytes(APP_PAGE.encode(), "text/html; charset=utf-8")
        if path in ("/store", "/store/rings"):
            return self.send_bytes(STORE_PAGE.format(name="Rings" if path.endswith("rings") else "Store").encode(), "text/html; charset=utf-8")
        if path == "/checkout":
            return self.send_bytes(CHECKOUT_PAGE.encode(), "text/html; charset=utf-8")
        if path in ("/members/orders", "/members/settings"):
            name = "Orders" if path.endswith("orders") else "Settings"
            return self.send_bytes(GUARD_PAGE.format(name=name).encode(), "text/html; charset=utf-8")
        if path == "/hash":
            return self.send_bytes(HASH_PAGE.encode(), "text/html; charset=utf-8")
        if path in ("/boot", "/collections/all"):
            return self.send_bytes(BOOT_PAGE.encode(), "text/html; charset=utf-8")
        if path == "/account":
            if not self.signed_in():
                return self.redirect("/login?next=/account")
            return self.send_page(HTTPStatus.OK, "<h1>Account</h1><p data-testid=\"welcome\">Welcome back, Priya</p>", "Account")
        if path == "/login":
            token, set_cookie = self.csrf_cookie()
            return self.send_page(HTTPStatus.OK, login_form("/login", csrf=token), "Sign in", [("Set-Cookie", set_cookie)])
        if path == "/login-js":
            token, set_cookie = self.csrf_cookie()
            body = login_form("", js=True) + (
                "<script>"
                'document.getElementById("login").addEventListener("submit", async (e) => {'
                "  e.preventDefault();"
                "  const f = new FormData(e.target);"
                '  const res = await fetch("/api/login", { method: "POST", headers: { "content-type": "application/json", "x-csrf": %r },'
                '    body: JSON.stringify({ email: f.get("email"), password: f.get("password") }) });'
                "  const data = await res.json();"
                '  if (!res.ok) { document.querySelector("h1").insertAdjacentHTML("afterend", \'<p class="err" data-testid="login-error">\' + data.error + "</p>"); return; }'
                "  window.location.href = data.url;"
                "});"
                "</script>"
            ) % token
            return self.send_page(HTTPStatus.OK, body, "Sign in", [("Set-Cookie", set_cookie)])
        if path == "/prevent-default-form":
            body = (
                '<h1>Search</h1><form id="search"><input name="q" value="hello"><button type="submit">Go</button></form>'
                '<p data-testid="result"></p>'
                '<script>document.getElementById("search").addEventListener("submit", (e) => { e.preventDefault();'
                ' document.querySelector("[data-testid=result]").textContent = "handled by the page: " + new FormData(e.target).get("q"); });</script>'
            )
            return self.send_page(HTTPStatus.OK, body, "Search")
        if path == "/account/overview":
            return self.send_page(HTTPStatus.OK, asset_page("Account overview", next_app=True), "Account overview")
        if path == "/pricing":
            moves = parse_qs(urlsplit(self.path).query).get("self") == ["1"]
            return self.send_page(HTTPStatus.OK, asset_page("Pricing", "/pricing" if moves else None), "Pricing")
        if path in ("/_next/static/chunks/fixture-main.js", "/_next/static/chunks/fixture-lazy.js"):
            key = "main" if path.endswith("main.js") else "lazy"
            return self.send_bytes(f'document.documentElement.dataset.{key} = "1";'.encode(), "application/javascript")
        if path == "/account/style.css":
            return self.send_bytes(ACCOUNT_CSS, "text/css")
        if path == "/account/js-style.css":
            return self.send_bytes(ACCOUNT_JS_CSS, "text/css")
        if path == "/images/pic.png":
            return self.send_bytes(PIC_PNG, "image/png")
        if path == "/images/ui/icon.svg":
            return self.send_bytes(ICON_SVG, "image/svg+xml")
        if path == "/forbidden":
            # a bare refusal without a login form — the proxy shows its own explanation for these
            return self.send_page(HTTPStatus.FORBIDDEN, "<h1>Forbidden</h1>", "Forbidden")
        if path == "/whoami":
            return self.send_json(HTTPStatus.OK, {"session": self.signed_in()})
        if path == "/headers":
            # what the site sees — the proxy must never pass Redline's hop-by-hop headers or cookies on
            return self.send_json(HTTPStatus.OK, {"headers": {k.lower(): v for k, v in self.headers.items()}})
        return super().do_GET()

    def do_POST(self):
        path = urlsplit(self.path).path
        raw = self.body()
        if path == "/login":
            fields = {k: v[0] for k, v in parse_qs(raw.decode(errors="replace")).items()}
            token, set_cookie = self.csrf_cookie()
            if fields.get("csrf") != self.cookies().get(CSRF_COOKIE):
                return self.send_page(HTTPStatus.FORBIDDEN, login_form("/login", "Session expired — try again", csrf=token), "Sign in", [("Set-Cookie", set_cookie)])
            if fields.get("password") != PASSWORD:
                return self.send_page(HTTPStatus.UNAUTHORIZED, login_form("/login", "Wrong password", csrf=token), "Sign in", [("Set-Cookie", set_cookie)])
            next_path = parse_qs(urlsplit(self.path).query).get("next", ["/account"])[0]
            return self.redirect(next_path if next_path.startswith("/") else "/account", [("Set-Cookie", self.session_cookie())])
        if path == "/api/login":
            try:
                data = json.loads(raw or b"{}")
            except ValueError:
                data = {}
            if self.headers.get("x-csrf") != self.cookies().get(CSRF_COOKIE):
                return self.send_json(HTTPStatus.FORBIDDEN, {"error": "Session expired — try again"})
            if data.get("password") != PASSWORD:
                return self.send_json(HTTPStatus.UNAUTHORIZED, {"error": "Wrong password"})
            return self.send_json(HTTPStatus.OK, {"url": self.absolute("/account")}, [("Set-Cookie", self.session_cookie())])
        # everything else: what http.server answers when it has no do_POST (fixtures rely on the 501)
        self.send_error(HTTPStatus.NOT_IMPLEMENTED, "Unsupported method ('POST')")

    def log_message(self, fmt, *args):
        # same format as http.server, but never a cookie value
        sys.stderr.write("%s - - [%s] %s\n" % (self.address_string(), self.log_date_time_string(), fmt % args))


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 3999
    with ThreadingHTTPServer(("", port), Handler) as httpd:
        print(f"Serving fixtures on port {port} (http.server + login flow)", flush=True)
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass

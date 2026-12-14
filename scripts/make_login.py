#!/usr/bin/env python3
"""Generate the single-address version (login + projects) from the official page.

    python3 scripts/make_login.py            # writes app-*/index.html

Never edit the generated page by hand: change d3a3dfff785e5c63/index.html or scripts/login_gate.js and run this again.
It fails on purpose if a piece of configuration changed shape, so the access key can never slip into the public page.
"""
import glob, json, re, sys

HUB = "https://newbreak-costs-api.prof-leosantana.workers.dev"
SRC = "d3a3dfff785e5c63/index.html"
NEUTRAL = [
    ('placeholder="2104680678696153090 - Juci&#10;2104680950134730754 - Juci 2"', 'placeholder="ID da conta de anúncios - Nome&#10;ID da conta de anúncios - Nome 2"'),
    ("TROYA-177 - 28/09", "PROJETO-177 - 28/09"),
]


def main():
    out_dirs = glob.glob("app-*")
    if len(out_dirs) != 1:
        sys.exit("expected exactly one app-* folder")
    s = open(SRC, encoding="utf-8").read()

    def sub(old, new, count=1):
        nonlocal s
        if s.count(old) != count:
            sys.exit("pattern changed: %r (found %d, expected %d)" % (old[:70], s.count(old), count))
        s = s.replace(old, new)

    key = re.search(r"const COSTS_API_KEY = '([^']+)';", s).group(1)
    accounts = re.search(r"  const STATIC_ACCOUNTS = \[(.*?)\];", s, re.S)
    static = [{"key": k, "label": v} for k, v in re.findall(r"\{key:'([^']+)', label:'([^']+)'\}", accounts.group(1))]
    sub(accounts.group(0), "  const STATIC_ACCOUNTS = RASTRO.accounts;")
    sub("const COSTS_API_KEY = '%s';" % key, "const COSTS_API_KEY = RASTRO.token;")
    literals = s.count("'" + HUB)
    if literals != s.count(HUB) or not literals:
        sys.exit("a server address is written in a new way")
    s = s.replace("'" + HUB, "RASTRO.api + '")
    sub("localStorage.getItem('nb_' + key)", "localStorage.getItem(RASTRO.prefix + key)")
    sub("localStorage.setItem('nb_' + key", "localStorage.setItem(RASTRO.prefix + key")
    s = re.sub(r"'nb_(mgc[A-Za-z]+)'", r"RASTRO.prefix + '\1'", s)
    sub("const data = {vini:{}, pretorian:{}, neia:{}, alan:{}, troya:{}};", "const data = RASTRO.emptyData();")
    sub("const DATA_API = './data.json';", "const DATA_API = RASTRO.dataUrl;")
    for old, new in NEUTRAL:
        if old not in s:
            sys.exit("pattern changed: %r" % old[:70])
        s = s.replace(old, new)

    # the app only runs after login and a project are set
    mark = "<script>\n(function(){\n"
    sub(mark, "<script>\nif (window.RASTRO) (function(){\n")
    gate = open("scripts/login_gate.js", encoding="utf-8").read()
    gate = gate.replace("__HUB__", HUB).replace("__STATIC_MAIN__", json.dumps(static, ensure_ascii=False)).replace("__MAIN_DATA__", "../d3a3dfff785e5c63/data.json")
    i = s.index("<script>\nif (window.RASTRO)")
    s = s[:i] + "<script>\n" + gate + "</script>\n" + s[i:]

    if key in s:
        sys.exit("access key would be published")
    open(out_dirs[0] + "/index.html", "w", encoding="utf-8").write(s)
    print(out_dirs[0], "ok:", literals, "server addresses,", len(static), "fixed accounts in the main project")


if __name__ == "__main__":
    main()

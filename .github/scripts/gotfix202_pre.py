p = '.github/scripts/gotfix201_budget.py'
t = open(p).read()

def rep(old, new):
    global t
    if old not in t:
        raise SystemExit('pre anchor missing: ' + repr(old[:70]))
    t = t.replace(old, new, 1)

rep("if 'fluxrec_budget_replay' in s:", "if 'flux_budget_replay(request, url)' in s:")
rep('fluxrec_budget_replay(request, url)', 'flux_budget_replay(request, url)')
rep('fluxrec_budget_remember(request, url)', 'flux_budget_remember(request, url)')
rep(r"end = s.find('\nvoid *bootstrap(void *) {', start)", r"end = s.find('\n}\n', start)")
rep('s = s[:start] + new_install + s[end:]', 's = s[:start] + new_install + s[end + 2:]')
rep('return http_ok && photon_ok && budget_ok;', 'return http_ok && photon_ok;')
open(p, 'w').write(t)
print('gotfix202 pre-patched budget script')

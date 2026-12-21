import sys

path = sys.argv[1]
src = open(path).read()

def repl(src, sig, body):
    start = src.find('.method ' + sig)
    if start < 0:
        raise SystemExit('method not found: ' + sig)
    end = src.find('.end method', start)
    if end < 0:
        raise SystemExit('end not found: ' + sig)
    end += len('.end method')
    nl = chr(10)
    new = '.method ' + sig + nl + body + nl + '.end method'
    return src[:start] + new + src[end:]

path_sig = 'public getAssetPackPath(Ljava/lang/String;)Ljava/lang/String;'
body_path = '''    .locals 0
    invoke-static {p1}, Lcom/fluxrec/PackShim;->path(Ljava/lang/String;)Ljava/lang/String;
    move-result-object p1
    return-object p1'''

states_sig = 'public getAssetPackStates([Ljava/lang/String;Lcom/unity3d/player/IAssetPackManagerStatusQueryCallback;)V'
body_states = '''    .locals 5
    array-length v0, p1
    new-array v1, v0, [I
    new-array v2, v0, [I
    const/4 v3, 0
    :loop
    if-ge v3, v0, :done
    const/4 v4, 4
    aput v4, v1, v3
    const/4 v4, 0
    aput v4, v2, v3
    add-int/lit8 v3, v3, 1
    goto :loop
    :done
    const-wide/16 v3, 0
    invoke-interface {p2, v3, v4, p1, v1, v2}, Lcom/unity3d/player/IAssetPackManagerStatusQueryCallback;->onStatusResult(J[Ljava/lang/String;[I[I)V
    return-void'''

dl_sig = 'public downloadAssetPacks([Ljava/lang/String;Lcom/unity3d/player/IAssetPackManagerDownloadStatusCallback;)V'
body_dl = '''    .locals 10
    array-length v0, p1
    const/4 v1, 0
    :dloop
    if-ge v1, v0, :ddone
    aget-object v2, p1, v1
    const/4 v3, 4
    const-wide/16 v4, 0
    const-wide/16 v6, 0
    const/4 v8, 100
    const/4 v9, 0
    invoke-interface {p2, v2, v3, v4, v5, v6, v7, v8, v9}, Lcom/unity3d/player/IAssetPackManagerDownloadStatusCallback;->onStatusUpdate(Ljava/lang/String;IJJII)V
    add-int/lit8 v1, v1, 1
    goto :dloop
    :ddone
    return-void'''

src = repl(src, path_sig, body_path)
src = repl(src, states_sig, body_states)
src = repl(src, dl_sig, body_dl)
open(path, 'w').write(src)
print('patched', path)

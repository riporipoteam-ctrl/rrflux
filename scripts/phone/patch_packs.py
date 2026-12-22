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
body_states = '''    .locals 10
    move-object v0, p2
    move-object v6, p1
    array-length v7, v6
    new-array v4, v7, [I
    new-array v5, v7, [I
    const/4 v8, 0
    :loop
    if-ge v8, v7, :done
    const/4 v9, 4
    aput v9, v4, v8
    const/4 v9, 0
    aput v9, v5, v8
    add-int/lit8 v8, v8, 1
    goto :loop
    :done
    move-object v3, v6
    const-wide/16 v1, 0
    invoke-interface/range {v0 .. v5}, Lcom/unity3d/player/IAssetPackManagerStatusQueryCallback;->onStatusResult(J[Ljava/lang/String;[I[I)V
    return-void'''

dl_sig = 'public downloadAssetPacks([Ljava/lang/String;Lcom/unity3d/player/IAssetPackManagerDownloadStatusCallback;)V'
body_dl = '''    .locals 12
    move-object v0, p2
    move-object v9, p1
    array-length v10, v9
    const/4 v11, 0
    :dloop
    if-ge v11, v10, :ddone
    aget-object v1, v9, v11
    const/4 v2, 4
    const-wide/16 v3, 0
    const-wide/16 v5, 0
    const/16 v7, 100
    const/4 v8, 0
    invoke-interface/range {v0 .. v8}, Lcom/unity3d/player/IAssetPackManagerDownloadStatusCallback;->onStatusUpdate(Ljava/lang/String;IJJII)V
    add-int/lit8 v11, v11, 1
    goto :dloop
    :ddone
    return-void'''

src = repl(src, path_sig, body_path)
src = repl(src, states_sig, body_states)
src = repl(src, dl_sig, body_dl)
open(path, 'w').write(src)
print('patched', path)

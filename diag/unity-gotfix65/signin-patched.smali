.class public Lcom/recroom/googleplaynative/SignInActivity;
.super Lcom/recroom/googleplaynative/UnityPlayerActivity;
.source "SignInActivity.java"


# static fields
.field private static instance:Lcom/recroom/googleplaynative/SignInActivity;


# instance fields
.field private final RC_SIGN_IN:I

.field private activeAccount:Lcom/google/android/gms/auth/api/signin/GoogleSignInAccount;

.field private callback:Lcom/recroom/googleplaynative/SignInCallback;

.field private latestDeepLink:Ljava/lang/String;

.field private signInStatusCode:I


# direct methods
.method public constructor <init>()V
    .registers 2

    .line 15
    invoke-direct {p0}, Lcom/recroom/googleplaynative/UnityPlayerActivity;-><init>()V

    const/16 v0, 0x57

    .line 17
    iput v0, p0, Lcom/recroom/googleplaynative/SignInActivity;->RC_SIGN_IN:I

    const/4 v0, 0x0

    .line 21
    iput-object v0, p0, Lcom/recroom/googleplaynative/SignInActivity;->latestDeepLink:Ljava/lang/String;

    return-void
.end method

.method public static Instance()Lcom/recroom/googleplaynative/SignInActivity;
    .registers 1

    .line 26
    sget-object v0, Lcom/recroom/googleplaynative/SignInActivity;->instance:Lcom/recroom/googleplaynative/SignInActivity;

    return-object v0
.end method

.method private ReportSignInSuccess()V
    .registers 4
    iget-object v0, p0, Lcom/recroom/googleplaynative/SignInActivity;->callback:Lcom/recroom/googleplaynative/SignInCallback;
    if-nez v0, :cond_ok
    const/4 v1, 0x0
    const-string v2, ""
    const-string v3, ""
    invoke-interface {v0, v1, v2, v3}, Lcom/recroom/googleplaynative/SignInCallback;->JNICallback_OnSignInComplete(ZLjava/lang/String;Ljava/lang/String;)V
    return-void
    :cond_ok
    const/4 v1, 0x1
    const-string v2, "fluxrec-dev-android"
    const-string v3, "fluxrec-dev-token"
    invoke-interface {v0, v1, v2, v3}, Lcom/recroom/googleplaynative/SignInCallback;->JNICallback_OnSignInComplete(ZLjava/lang/String;Ljava/lang/String;)V
    return-void
.end method

.method private handleDeepLink(Landroid/content/Intent;)V
    .registers 3

    .line 216
    invoke-static {}, Lcom/google/firebase/dynamiclinks/FirebaseDynamicLinks;->getInstance()Lcom/google/firebase/dynamiclinks/FirebaseDynamicLinks;

    move-result-object v0

    .line 217
    invoke-virtual {v0, p1}, Lcom/google/firebase/dynamiclinks/FirebaseDynamicLinks;->getDynamicLink(Landroid/content/Intent;)Lcom/google/android/gms/tasks/Task;

    move-result-object p1

    new-instance v0, Lcom/recroom/googleplaynative/SignInActivity$$ExternalSyntheticLambda0;

    invoke-direct {v0, p0}, Lcom/recroom/googleplaynative/SignInActivity$$ExternalSyntheticLambda0;-><init>(Lcom/recroom/googleplaynative/SignInActivity;)V

    .line 218
    invoke-virtual {p1, p0, v0}, Lcom/google/android/gms/tasks/Task;->addOnSuccessListener(Landroid/app/Activity;Lcom/google/android/gms/tasks/OnSuccessListener;)Lcom/google/android/gms/tasks/Task;

    move-result-object p1

    new-instance v0, Lcom/recroom/googleplaynative/SignInActivity$$ExternalSyntheticLambda1;

    invoke-direct {v0, p0}, Lcom/recroom/googleplaynative/SignInActivity$$ExternalSyntheticLambda1;-><init>(Lcom/recroom/googleplaynative/SignInActivity;)V

    .line 230
    invoke-virtual {p1, p0, v0}, Lcom/google/android/gms/tasks/Task;->addOnFailureListener(Landroid/app/Activity;Lcom/google/android/gms/tasks/OnFailureListener;)Lcom/google/android/gms/tasks/Task;

    return-void
.end method

.method private handleSignInResult(Lcom/google/android/gms/tasks/Task;)V
    .registers 5
    .annotation system Ldalvik/annotation/Signature;
        value = {
            "(",
            "Lcom/google/android/gms/tasks/Task<",
            "Lcom/google/android/gms/auth/api/signin/GoogleSignInAccount;",
            ">;)V"
        }
    .end annotation

    .line 187
    :try_start_0
    const-class v0, Lcom/google/android/gms/common/api/ApiException;

    invoke-virtual {p1, v0}, Lcom/google/android/gms/tasks/Task;->getResult(Ljava/lang/Class;)Ljava/lang/Object;

    move-result-object p1

    check-cast p1, Lcom/google/android/gms/auth/api/signin/GoogleSignInAccount;

    iput-object p1, p0, Lcom/recroom/googleplaynative/SignInActivity;->activeAccount:Lcom/google/android/gms/auth/api/signin/GoogleSignInAccount;

    .line 188
    invoke-direct {p0}, Lcom/recroom/googleplaynative/SignInActivity;->ReportSignInSuccess()V
    :try_end_d
    .catch Lcom/google/android/gms/common/api/ApiException; {:try_start_0 .. :try_end_d} :catch_e

    goto :goto_44

    :catch_e
    move-exception p1

    .line 194
    invoke-virtual {p1}, Lcom/google/android/gms/common/api/ApiException;->getStatusCode()I

    move-result p1

    iput p1, p0, Lcom/recroom/googleplaynative/SignInActivity;->signInStatusCode:I

    .line 195
    iget-object p1, p0, Lcom/recroom/googleplaynative/SignInActivity;->callback:Lcom/recroom/googleplaynative/SignInCallback;

    if-nez p1, :cond_36

    .line 197
    new-instance p1, Ljava/lang/StringBuilder;

    const-string v0, "No callback object was present, sign-in exception "

    invoke-direct {p1, v0}, Ljava/lang/StringBuilder;-><init>(Ljava/lang/String;)V

    iget v0, p0, Lcom/recroom/googleplaynative/SignInActivity;->signInStatusCode:I

    invoke-virtual {p1, v0}, Ljava/lang/StringBuilder;->append(I)Ljava/lang/StringBuilder;

    move-result-object p1

    const-string v0, " will not be reported"

    invoke-virtual {p1, v0}, Ljava/lang/StringBuilder;->append(Ljava/lang/String;)Ljava/lang/StringBuilder;

    move-result-object p1

    invoke-virtual {p1}, Ljava/lang/StringBuilder;->toString()Ljava/lang/String;

    move-result-object p1

    const-string v0, "RecRoom"

    invoke-static {v0, p1}, Landroid/util/Log;->e(Ljava/lang/String;Ljava/lang/String;)I

    return-void

    .line 200
    :cond_36
    new-instance v0, Ljava/lang/String;

    invoke-direct {v0}, Ljava/lang/String;-><init>()V

    new-instance v1, Ljava/lang/String;

    invoke-direct {v1}, Ljava/lang/String;-><init>()V

    const/4 v2, 0x0

    invoke-interface {p1, v2, v0, v1}, Lcom/recroom/googleplaynative/SignInCallback;->JNICallback_OnSignInComplete(ZLjava/lang/String;Ljava/lang/String;)V

    :goto_44
    return-void
.end method

.method private logIntent(Ljava/lang/String;Landroid/content/Intent;)V
    .registers 7

    .line 206
    invoke-virtual {p2}, Landroid/content/Intent;->getExtras()Landroid/os/Bundle;

    move-result-object p2

    if-eqz p2, :cond_4e

    .line 208
    invoke-virtual {p2}, Landroid/os/Bundle;->keySet()Ljava/util/Set;

    move-result-object v0

    invoke-interface {v0}, Ljava/util/Set;->iterator()Ljava/util/Iterator;

    move-result-object v0

    :goto_e
    invoke-interface {v0}, Ljava/util/Iterator;->hasNext()Z

    move-result v1

    if-eqz v1, :cond_4e

    invoke-interface {v0}, Ljava/util/Iterator;->next()Ljava/lang/Object;

    move-result-object v1

    check-cast v1, Ljava/lang/String;

    .line 209
    new-instance v2, Ljava/lang/StringBuilder;

    invoke-direct {v2}, Ljava/lang/StringBuilder;-><init>()V

    invoke-virtual {v2, p1}, Ljava/lang/StringBuilder;->append(Ljava/lang/String;)Ljava/lang/StringBuilder;

    move-result-object v2

    const-string v3, ":: "

    invoke-virtual {v2, v3}, Ljava/lang/StringBuilder;->append(Ljava/lang/String;)Ljava/lang/StringBuilder;

    move-result-object v2

    invoke-virtual {v2, v1}, Ljava/lang/StringBuilder;->append(Ljava/lang/String;)Ljava/lang/StringBuilder;

    move-result-object v2

    const-string v3, " : "

    invoke-virtual {v2, v3}, Ljava/lang/StringBuilder;->append(Ljava/lang/String;)Ljava/lang/StringBuilder;

    move-result-object v2

    invoke-virtual {p2, v1}, Landroid/os/Bundle;->get(Ljava/lang/String;)Ljava/lang/Object;

    move-result-object v3

    if-eqz v3, :cond_3e

    invoke-virtual {p2, v1}, Landroid/os/Bundle;->get(Ljava/lang/String;)Ljava/lang/Object;

    move-result-object v1

    goto :goto_40

    :cond_3e
    const-string v1, "NULL"

    :goto_40
    invoke-virtual {v2, v1}, Ljava/lang/StringBuilder;->append(Ljava/lang/Object;)Ljava/lang/StringBuilder;

    move-result-object v1

    invoke-virtual {v1}, Ljava/lang/StringBuilder;->toString()Ljava/lang/String;

    move-result-object v1

    const-string v2, "RecRoom"

    invoke-static {v2, v1}, Landroid/util/Log;->i(Ljava/lang/String;Ljava/lang/String;)I

    goto :goto_e

    :cond_4e
    return-void
.end method


# virtual methods
.method public JNICall_consumeDeepLink()V
    .registers 2

    const/4 v0, 0x0

    .line 243
    iput-object v0, p0, Lcom/recroom/googleplaynative/SignInActivity;->latestDeepLink:Ljava/lang/String;

    return-void
.end method

.method public JNICall_getLatestDeepLink()Ljava/lang/String;
    .registers 2

    .line 238
    iget-object v0, p0, Lcom/recroom/googleplaynative/SignInActivity;->latestDeepLink:Ljava/lang/String;

    return-object v0
.end method

.method public attachListener(Lcom/recroom/googleplaynative/SignInCallback;)V
    .registers 2

    .line 81
    iput-object p1, p0, Lcom/recroom/googleplaynative/SignInActivity;->callback:Lcom/recroom/googleplaynative/SignInCallback;

    return-void
.end method

.method public getStatusCode()I
    .registers 2

    .line 140
    iget v0, p0, Lcom/recroom/googleplaynative/SignInActivity;->signInStatusCode:I

    return v0
.end method

.method public invokeSignIn()V
    .registers 2
    invoke-direct {p0}, Lcom/recroom/googleplaynative/SignInActivity;->ReportSignInSuccess()V
    return-void
.end method

.method public isTokenExpired()Z
    .registers 2
    const/4 v0, 0x0
    return v0
.end method

.method synthetic lambda$handleDeepLink$1$com-recroom-googleplaynative-SignInActivity(Lcom/google/firebase/dynamiclinks/PendingDynamicLinkData;)V
    .registers 4

    .line 0
    if-eqz p1, :cond_29

    .line 220
    invoke-virtual {p1}, Lcom/google/firebase/dynamiclinks/PendingDynamicLinkData;->getLink()Landroid/net/Uri;

    move-result-object p1

    .line 222
    new-instance v0, Ljava/lang/StringBuilder;

    const-string v1, "getDynamicLink:onSuccess: "

    invoke-direct {v0, v1}, Ljava/lang/StringBuilder;-><init>(Ljava/lang/String;)V

    invoke-virtual {v0, p1}, Ljava/lang/StringBuilder;->append(Ljava/lang/Object;)Ljava/lang/StringBuilder;

    move-result-object v0

    invoke-virtual {v0}, Ljava/lang/StringBuilder;->toString()Ljava/lang/String;

    move-result-object v0

    const-string v1, "RecRoom"

    invoke-static {v1, v0}, Landroid/util/Log;->w(Ljava/lang/String;Ljava/lang/String;)I

    if-eqz p1, :cond_29

    .line 225
    invoke-virtual {p1}, Landroid/net/Uri;->toString()Ljava/lang/String;

    move-result-object p1

    iput-object p1, p0, Lcom/recroom/googleplaynative/SignInActivity;->latestDeepLink:Ljava/lang/String;

    .line 226
    const-string v0, "[LinkManager]"

    const-string v1, "ReceiveFirebaseDeepLink"

    invoke-static {v0, v1, p1}, Lcom/unity3d/player/UnityPlayer;->UnitySendMessage(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)V

    :cond_29
    return-void
.end method

.method synthetic lambda$handleDeepLink$2$com-recroom-googleplaynative-SignInActivity(Ljava/lang/Exception;)V
    .registers 4

    .line 0
    const/4 v0, 0x0

    .line 231
    iput-object v0, p0, Lcom/recroom/googleplaynative/SignInActivity;->latestDeepLink:Ljava/lang/String;

    .line 232
    const-string v0, "RecRoom"

    const-string v1, "getDynamicLink:onFailure"

    invoke-static {v0, v1, p1}, Landroid/util/Log;->w(Ljava/lang/String;Ljava/lang/String;Ljava/lang/Throwable;)I

    return-void
.end method

.method synthetic lambda$invokeSignIn$0$com-recroom-googleplaynative-SignInActivity(Lcom/google/android/gms/auth/api/signin/GoogleSignInClient;Lcom/google/android/gms/tasks/Task;)V
    .registers 5

    .line 108
    :try_start_0
    const-class v0, Lcom/google/android/gms/common/api/ApiException;

    invoke-virtual {p2, v0}, Lcom/google/android/gms/tasks/Task;->getResult(Ljava/lang/Class;)Ljava/lang/Object;

    move-result-object p2

    check-cast p2, Lcom/google/android/gms/auth/api/signin/GoogleSignInAccount;

    iput-object p2, p0, Lcom/recroom/googleplaynative/SignInActivity;->activeAccount:Lcom/google/android/gms/auth/api/signin/GoogleSignInAccount;

    .line 109
    invoke-direct {p0}, Lcom/recroom/googleplaynative/SignInActivity;->ReportSignInSuccess()V
    :try_end_d
    .catch Lcom/google/android/gms/common/api/ApiException; {:try_start_0 .. :try_end_d} :catch_e

    goto :goto_55

    :catch_e
    move-exception p2

    .line 117
    invoke-virtual {p2}, Lcom/google/android/gms/common/api/ApiException;->getStatusCode()I

    move-result v0

    const/4 v1, 0x4

    if-ne v0, v1, :cond_20

    .line 120
    invoke-virtual {p1}, Lcom/google/android/gms/auth/api/signin/GoogleSignInClient;->getSignInIntent()Landroid/content/Intent;

    move-result-object p1

    const/16 p2, 0x57

    .line 121
    invoke-virtual {p0, p1, p2}, Lcom/recroom/googleplaynative/SignInActivity;->startActivityForResult(Landroid/content/Intent;I)V

    goto :goto_55

    .line 125
    :cond_20
    invoke-virtual {p2}, Lcom/google/android/gms/common/api/ApiException;->getStatusCode()I

    move-result p1

    iput p1, p0, Lcom/recroom/googleplaynative/SignInActivity;->signInStatusCode:I

    .line 126
    iget-object p1, p0, Lcom/recroom/googleplaynative/SignInActivity;->callback:Lcom/recroom/googleplaynative/SignInCallback;

    if-nez p1, :cond_47

    .line 128
    new-instance p1, Ljava/lang/StringBuilder;

    const-string p2, "No callback object was present, sign-in exception "

    invoke-direct {p1, p2}, Ljava/lang/StringBuilder;-><init>(Ljava/lang/String;)V

    iget p2, p0, Lcom/recroom/googleplaynative/SignInActivity;->signInStatusCode:I

    invoke-virtual {p1, p2}, Ljava/lang/StringBuilder;->append(I)Ljava/lang/StringBuilder;

    move-result-object p1

    const-string p2, " will not be reported"

    invoke-virtual {p1, p2}, Ljava/lang/StringBuilder;->append(Ljava/lang/String;)Ljava/lang/StringBuilder;

    move-result-object p1

    invoke-virtual {p1}, Ljava/lang/StringBuilder;->toString()Ljava/lang/String;

    move-result-object p1

    const-string p2, "RecRoom"

    invoke-static {p2, p1}, Landroid/util/Log;->e(Ljava/lang/String;Ljava/lang/String;)I

    return-void

    .line 131
    :cond_47
    new-instance p2, Ljava/lang/String;

    invoke-direct {p2}, Ljava/lang/String;-><init>()V

    new-instance v0, Ljava/lang/String;

    invoke-direct {v0}, Ljava/lang/String;-><init>()V

    const/4 v1, 0x0

    invoke-interface {p1, v1, p2, v0}, Lcom/recroom/googleplaynative/SignInCallback;->JNICallback_OnSignInComplete(ZLjava/lang/String;Ljava/lang/String;)V

    :goto_55
    return-void
.end method

.method public onActivityResult(IILandroid/content/Intent;)V
    .registers 4

    .line 171
    invoke-super {p0, p1, p2, p3}, Lcom/recroom/googleplaynative/UnityPlayerActivity;->onActivityResult(IILandroid/content/Intent;)V

    const/16 p2, 0x57

    if-ne p1, p2, :cond_e

    .line 178
    invoke-static {p3}, Lcom/google/android/gms/auth/api/signin/GoogleSignIn;->getSignedInAccountFromIntent(Landroid/content/Intent;)Lcom/google/android/gms/tasks/Task;

    move-result-object p1

    .line 179
    invoke-direct {p0, p1}, Lcom/recroom/googleplaynative/SignInActivity;->handleSignInResult(Lcom/google/android/gms/tasks/Task;)V

    :cond_e
    return-void
.end method

.method protected onCreate(Landroid/os/Bundle;)V
    .registers 4

    .line 64
    invoke-virtual {p0}, Lcom/recroom/googleplaynative/SignInActivity;->getIntent()Landroid/content/Intent;

    move-result-object v0

    .line 65
    const-string v1, "onCreate"

    invoke-direct {p0, v1, v0}, Lcom/recroom/googleplaynative/SignInActivity;->logIntent(Ljava/lang/String;Landroid/content/Intent;)V

    .line 67
    invoke-direct {p0, v0}, Lcom/recroom/googleplaynative/SignInActivity;->handleDeepLink(Landroid/content/Intent;)V

    .line 69
    iget-object v0, p0, Lcom/recroom/googleplaynative/SignInActivity;->mUnityPlayer:Lcom/unity3d/player/UnityPlayerForActivityOrService;

    if-eqz v0, :cond_18

    .line 70
    iget-object v0, p0, Lcom/recroom/googleplaynative/SignInActivity;->mUnityPlayer:Lcom/unity3d/player/UnityPlayerForActivityOrService;

    invoke-virtual {v0}, Lcom/unity3d/player/UnityPlayerForActivityOrService;->destroy()V

    const/4 v0, 0x0

    .line 71
    iput-object v0, p0, Lcom/recroom/googleplaynative/SignInActivity;->mUnityPlayer:Lcom/unity3d/player/UnityPlayerForActivityOrService;

    .line 74
    :cond_18
    invoke-super {p0, p1}, Lcom/recroom/googleplaynative/UnityPlayerActivity;->onCreate(Landroid/os/Bundle;)V

    .line 76
    sput-object p0, Lcom/recroom/googleplaynative/SignInActivity;->instance:Lcom/recroom/googleplaynative/SignInActivity;

    return-void
.end method

.method protected onNewIntent(Landroid/content/Intent;)V
    .registers 4

    .line 42
    new-instance v0, Landroid/content/Intent;

    const-class v1, Lcom/google/firebase/messaging/MessageForwardingService;

    invoke-direct {v0, p0, v1}, Landroid/content/Intent;-><init>(Landroid/content/Context;Ljava/lang/Class;)V

    .line 43
    const-string v1, "com.google.android.c2dm.intent.RECEIVE"

    invoke-virtual {v0, v1}, Landroid/content/Intent;->setAction(Ljava/lang/String;)Landroid/content/Intent;

    .line 44
    invoke-virtual {v0, p1}, Landroid/content/Intent;->putExtras(Landroid/content/Intent;)Landroid/content/Intent;

    .line 45
    invoke-virtual {p1}, Landroid/content/Intent;->getData()Landroid/net/Uri;

    move-result-object v1

    invoke-virtual {v0, v1}, Landroid/content/Intent;->setData(Landroid/net/Uri;)Landroid/content/Intent;

    .line 46
    invoke-static {p0, v0}, Lcom/google/firebase/messaging/MessageForwardingService;->enqueueWork(Landroid/content/Context;Landroid/content/Intent;)V

    .line 48
    const-string v0, "onNewIntent"

    invoke-direct {p0, v0, p1}, Lcom/recroom/googleplaynative/SignInActivity;->logIntent(Ljava/lang/String;Landroid/content/Intent;)V

    .line 50
    invoke-direct {p0, p1}, Lcom/recroom/googleplaynative/SignInActivity;->handleDeepLink(Landroid/content/Intent;)V

    .line 52
    invoke-super {p0, p1}, Lcom/recroom/googleplaynative/UnityPlayerActivity;->onNewIntent(Landroid/content/Intent;)V

    return-void
.end method

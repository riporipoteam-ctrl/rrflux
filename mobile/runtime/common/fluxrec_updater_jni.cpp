
#include <jni.h>
#include <cstdio>
#include <cstring>
#include <string>
#include <android/log.h>
#define ULOG(...) __android_log_print(ANDROID_LOG_INFO,"FluxRecUpdater",__VA_ARGS__)
namespace {
jobject activity(JNIEnv* e){jclass c=e->FindClass("com/unity3d/player/UnityPlayer");if(!c){e->ExceptionClear();return nullptr;}jfieldID f=e->GetStaticFieldID(c,"currentActivity","Landroid/app/Activity;");if(!f){e->ExceptionClear();return nullptr;}return e->GetStaticObjectField(c,f);}
std::string jstr(JNIEnv* e,jstring s){if(!s)return "";const char* p=e->GetStringUTFChars(s,nullptr);std::string r=p?p:"";if(p)e->ReleaseStringUTFChars(s,p);return r;}
jobject open_stream(JNIEnv* e,const std::string& url){
 jclass uc=e->FindClass("java/net/URL");jmethodID ctor=e->GetMethodID(uc,"<init>","(Ljava/lang/String;)V");
 jobject u=e->NewObject(uc,ctor,e->NewStringUTF(url.c_str()));
 jmethodID oc=e->GetMethodID(uc,"openConnection","()Ljava/net/URLConnection;");jobject conn=e->CallObjectMethod(u,oc);
 jclass cc=e->GetObjectClass(conn);
 e->CallVoidMethod(conn,e->GetMethodID(cc,"setConnectTimeout","(I)V"),15000);
 e->CallVoidMethod(conn,e->GetMethodID(cc,"setReadTimeout","(I)V"),120000);
 jobject in=e->CallObjectMethod(conn,e->GetMethodID(cc,"getInputStream","()Ljava/io/InputStream;"));
 if(e->ExceptionCheck()){e->ExceptionClear();return nullptr;}return in;}
bool http_get(JavaVM* vm,const std::string& url,std::string* out){
 JNIEnv* e=nullptr;if(vm->AttachCurrentThread(&e,nullptr)!=JNI_OK)return false;
 jobject in=open_stream(e,url);if(!in)return false;
 jclass ic=e->GetObjectClass(in);jmethodID rd=e->GetMethodID(ic,"read","([B)I");
 jbyteArray buf=e->NewByteArray(16384);out->clear();
 while(true){jint n=e->CallIntMethod(in,rd,buf);if(e->ExceptionCheck()){e->ExceptionClear();return false;}if(n<0)break;if(n==0)continue;jbyte* p=e->GetByteArrayElements(buf,nullptr);out->append((char*)p,n);e->ReleaseByteArrayElements(buf,p,JNI_ABORT);}
 e->CallVoidMethod(in,e->GetMethodID(ic,"close","()V"));return true;}
std::string files_dir(JavaVM* vm){
 JNIEnv* e=nullptr;if(vm->AttachCurrentThread(&e,nullptr)!=JNI_OK)return "";
 jobject a=activity(e);if(!a)return "";jclass ac=e->GetObjectClass(a);
 jobject f=e->CallObjectMethod(a,e->GetMethodID(ac,"getFilesDir","()Ljava/io/File;"));
 jclass fc=e->GetObjectClass(f);jstring s=(jstring)e->CallObjectMethod(f,e->GetMethodID(fc,"getAbsolutePath","()Ljava/lang/String;"));
 return jstr(e,s);}
bool download_verified(JavaVM* vm,const std::string& url,const std::string& sha,const std::string& dest){
 JNIEnv* e=nullptr;if(vm->AttachCurrentThread(&e,nullptr)!=JNI_OK)return false;
 jobject in=open_stream(e,url);if(!in)return false;
 jclass md=e->FindClass("java/security/MessageDigest");
 jobject dig=e->CallStaticObjectMethod(md,e->GetStaticMethodID(md,"getInstance","(Ljava/lang/String;)Ljava/security/MessageDigest;"),e->NewStringUTF("SHA-256"));
 jclass dc=e->GetObjectClass(dig);jmethodID upd=e->GetMethodID(dc,"update","([BII)V");
 std::string part=dest+".part";FILE* fp=fopen(part.c_str(),"wb");if(!fp)return false;
 jclass ic=e->GetObjectClass(in);jmethodID rd=e->GetMethodID(ic,"read","([B)I");jbyteArray buf=e->NewByteArray(65536);
 bool ok=true;while(true){jint n=e->CallIntMethod(in,rd,buf);if(e->ExceptionCheck()){e->ExceptionClear();ok=false;break;}if(n<0)break;if(n==0)continue;e->CallVoidMethod(dig,upd,buf,0,n);jbyte* p=e->GetByteArrayElements(buf,nullptr);if(fwrite(p,1,n,fp)!=(size_t)n)ok=false;e->ReleaseByteArrayElements(buf,p,JNI_ABORT);if(!ok)break;}
 fclose(fp);e->CallVoidMethod(in,e->GetMethodID(ic,"close","()V"));
 if(!ok){remove(part.c_str());return false;}
 jbyteArray d=(jbyteArray)e->CallObjectMethod(dig,e->GetMethodID(dc,"digest","()[B"));
 jbyte* p=e->GetByteArrayElements(d,nullptr);char hex[65];for(int i=0;i<32;i++)snprintf(hex+i*2,3,"%02x",(unsigned char)p[i]);e->ReleaseByteArrayElements(d,p,JNI_ABORT);
 ULOG("download sha256=%s expected=%s",hex,sha.c_str());
 if(!sha.empty()&&strcasecmp(hex,sha.c_str())!=0){remove(part.c_str());return false;}
 return rename(part.c_str(),dest.c_str())==0;}
void prompt_and_install(JavaVM* vm,const std::string& url,const std::string& sha,bool mandatory){
 std::string dir=files_dir(vm);if(dir.empty())return;
 std::string dest=dir+"/fluxrec-update.apk";
 if(!download_verified(vm,url,sha,dest)){ULOG("apk download/verify failed");return;}
 JNIEnv* e=nullptr;if(vm->AttachCurrentThread(&e,nullptr)!=JNI_OK)return;
 jobject a=activity(e);if(!a)return;
 jclass fc=e->FindClass("java/io/File");jobject file=e->NewObject(fc,e->GetMethodID(fc,"<init>","(Ljava/lang/String;)V"),e->NewStringUTF(dest.c_str()));
 jobject uri=nullptr;
 jclass ac=e->GetObjectClass(a);jstring pkg=(jstring)e->CallObjectMethod(a,e->GetMethodID(ac,"getPackageName","()Ljava/lang/String;"));
 std::string auth=jstr(e,pkg)+".fileprovider";
 jclass fpc=e->FindClass("androidx/core/content/FileProvider");
 if(fpc&&!e->ExceptionCheck()){jmethodID m=e->GetStaticMethodID(fpc,"getUriForFile","(Landroid/content/Context;Ljava/lang/String;Ljava/io/File;)Landroid/net/Uri;");if(m)uri=e->CallStaticObjectMethod(fpc,m,a,e->NewStringUTF(auth.c_str()),file);}
 if(e->ExceptionCheck())e->ExceptionClear();
 if(!uri){jclass uc2=e->FindClass("android/net/Uri");uri=e->CallStaticObjectMethod(uc2,e->GetStaticMethodID(uc2,"fromFile","(Ljava/io/File;)Landroid/net/Uri;"),file);}
 jclass ic2=e->FindClass("android/content/Intent");
 jobject intent=e->NewObject(ic2,e->GetMethodID(ic2,"<init>","(Ljava/lang/String;Landroid/net/Uri;)V"),e->NewStringUTF("android.intent.action.VIEW"),uri);
 jmethodID st=e->GetMethodID(ic2,"setDataAndType","(Landroid/net/Uri;Ljava/lang/String;)Landroid/content/Intent;");
 e->CallObjectMethod(intent,st,uri,e->NewStringUTF("application/vnd.android.package-archive"));
 e->CallObjectMethod(intent,e->GetMethodID(ic2,"addFlags","(I)Landroid/content/Intent;"),0x10000000|0x00000001);
 e->CallVoidMethod(a,e->GetMethodID(ac,"startActivity","(Landroid/content/Intent;)V"),intent);
 if(e->ExceptionCheck()){e->ExceptionClear();ULOG("install intent failed mandatory=%d",(int)mandatory);}}
} // namespace

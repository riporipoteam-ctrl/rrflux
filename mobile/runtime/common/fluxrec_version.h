#pragma once
#include <string>
#include <vector>
namespace fluxrec_version {
inline std::vector<int> parts(const std::string& v){std::vector<int> o;std::string c;for(char ch:v){if(ch=='.'){o.push_back(c.empty()?0:stoi(c));c.clear();}else if(ch>='0'&&ch<='9')c+=ch;}o.push_back(c.empty()?0:stoi(c));while(o.size()<3)o.push_back(0);return o;}
inline int compare(const std::string& a,const std::string& b){auto x=parts(a),y=parts(b);for(int i=0;i<3;i++){if(x[i]!=y[i])return x[i]<y[i]?-1:1;}return 0;}
enum class Decision{UpToDate,PatchAvailable,ApkAvailable,MandatoryApk,CheckFailed};
inline Decision decide(const std::string& installed,const std::string& latest,const std::string& min_supported,bool patch_covers){
 if(latest.empty())return Decision::CheckFailed;
 if(compare(installed,latest)>=0)return Decision::UpToDate;
 if(!min_supported.empty()&&compare(installed,min_supported)<0)return Decision::MandatoryApk;
 return patch_covers?Decision::PatchAvailable:Decision::ApkAvailable;}
}

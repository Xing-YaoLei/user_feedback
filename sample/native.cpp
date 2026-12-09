// External replay host. Build with a C++17 compiler in release mode.
#include <algorithm>
#include <chrono>
#include <cstdint>
#include <iostream>
#include <limits>
#include <stdexcept>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

using Groups = std::vector<std::vector<int>>;
using Runs = std::vector<std::vector<std::pair<int, int>>>;
struct Item { int step, page, kind; }; // -1 evicts, +1 loads
struct Component { int first, area, perimeter; };
struct Hit { int doc, start, end; };
struct Data {
    int cap=0, h=0, w=0, mode=0;
    Groups groups, docs;
    Runs runs;
    std::vector<int> word;
    std::vector<std::pair<int,int>> gaps;
};
struct Result {
    std::vector<Item> moves;
    std::vector<Component> parts;
    std::vector<Hit> hits;
};
Data read_input(int n, std::istream& in) {
    Data x;
    if(n==6){
        int steps; in>>x.cap>>steps; x.groups.resize(steps);
        for(auto& g:x.groups){int k; in>>k;g.resize(k);for(int& v:g)in>>v;}
    }else if(n==7){
        in>>x.h>>x.w>>x.mode; x.runs.resize(x.h);
        for(auto& row:x.runs){int k;in>>k;row.resize(k);for(auto& p:row)in>>p.first>>p.second;}
    }else if(n==10){
        int docs,k;in>>docs>>k; x.word.resize(k);x.gaps.resize(k-1);x.docs.resize(docs);
        for(int& v:x.word)in>>v;
        for(auto& p:x.gaps)in>>p.first>>p.second;
        for(auto& row:x.docs){int size;in>>size;row.resize(size);for(int& v:row)in>>v;}
    }else throw std::runtime_error("case must be 6, 7 or 10");
    if(!in)throw std::runtime_error("incomplete input");
    return x;
}
Result page_preview(const Data& x) {
    struct Slot {int page=-1,last=-1;};
    std::vector<Slot> slots(x.cap);
    std::unordered_map<int,int> where;
    Result out;
    for(int t=0;t<int(x.groups.size());++t){
        const auto& group=x.groups[t];
        for(int p:group){
            if(where.count(p)){slots[where[p]].last=t;continue;}
            int victim=-1;
            for(int i=0;i<x.cap;++i){
                if(slots[i].page<0){victim=i;break;}
                if(std::find(group.begin(),group.end(),slots[i].page)!=group.end())continue;
                if(victim<0||slots[i].last<slots[victim].last)victim=i;
            }
            if(victim<0)throw std::runtime_error("capacity exceeded");
            if(slots[victim].page>=0){
                out.moves.push_back({t,slots[victim].page,-1});where.erase(slots[victim].page);
            }
            slots[victim]={p,t};where[p]=victim;out.moves.push_back({t,p,1});
        }
    }
    return out;
}
Result image_preview(const Data& x, int mode) {
    std::vector<unsigned char> pix(size_t(x.h)*x.w);
    for(int y=0;y<x.h;++y)for(auto [a,b]:x.runs[y])
        std::fill(pix.begin()+y*x.w+a,pix.begin()+y*x.w+b,1);
    Result out;std::vector<int> q;
    for(int p=0;p<int(pix.size());++p){
        if(pix[p]!=1)continue;
        Component c{p,0,0};q.clear();q.push_back(p);pix[p]=2;
        for(size_t j=0;j<q.size();++j){
            int pos=q[j],y=pos/x.w,col=pos%x.w;++c.area;
            for(int dy=-1;dy<=1;++dy)for(int dx=-1;dx<=1;++dx){
                if(!dx&&!dy)continue;
                bool side=!dx||!dy;
                if(!side&&mode==4)continue;
                int yy=y+dy,xx=col+dx;
                if(yy<0||yy>=x.h||xx<0||xx>=x.w||pix[yy*x.w+xx]==0){if(side)++c.perimeter;continue;}
                int at=yy*x.w+xx;
                if(pix[at]==1){pix[at]=2;q.push_back(at);}
            }
        }
        out.parts.push_back(c);
    }
    return out;
}
Result phrase_preview(const Data& x, bool short_preview) {
    Result out;
    for(int d=0;d<int(x.docs.size());++d){
        const auto& text=x.docs[d];int n=int(text.size()),k=int(x.word.size());
        if(short_preview){
            for(int i=0;i<n;++i)if(text[i]==x.word.front()){
                int at=i;
                for(int j=1;j<k;++j){
                    auto [a,b]=x.gaps[j-1];int next=at+a;
                    while(next<n&&next<=at+b&&text[next]!=x.word[j])++next;
                    if(next>=n||next>at+b){at=-1;break;}at=next;
                }
                if(at>=0)out.hits.push_back({d,i,at});
            }
        }else{
            std::vector<int> ends(n,n),before(n,n);
            for(int i=0;i<n;++i)if(text[i]==x.word.back())ends[i]=i;
            for(int j=k-2;j>=0;--j){
                auto [a,b]=x.gaps[j];std::fill(before.begin(),before.end(),n);
                for(int i=0;i<n;++i)if(text[i]==x.word[j]){
                    int best=n;
                    for(int pos=i+a;pos<n&&pos<=i+b;++pos)best=std::min(best,ends[pos]);
                    before[i]=best;
                }
                before.swap(ends);
            }
            for(int i=0;i<n;++i)if(ends[i]<n)out.hits.push_back({d,i,ends[i]});
        }
    }
    return out;
}

Result replay(int n, const Data& x, bool preview) {
    if(n==6)return page_preview(x);
    if(n==7)return image_preview(x,preview?4:x.mode);
    return phrase_preview(x,preview);
}
void print_result(const Result& r,bool full){
    int loads=0;int64_t area=0,perimeter=0;uint64_t digest=0;
    auto append=[&](int a,int b,int c){for(int x:{a,b,c})digest=digest*1000003+uint32_t(x);};
    for(auto m:r.moves){loads+=m.kind==1;append(m.step,m.page,m.kind);if(full)std::cout<<m.step<<" "<<m.page<<" "<<m.kind<<"\n";}
    for(auto c:r.parts){area+=c.area;perimeter+=c.perimeter;append(c.first,c.area,c.perimeter);if(full)std::cout<<c.first<<" "<<c.area<<" "<<c.perimeter<<"\n";}
    for(auto h:r.hits){append(h.doc,h.start,h.end);if(full)std::cout<<h.doc<<" "<<h.start<<" "<<h.end<<"\n";}
    std::cout<<"loads="<<loads<<" components="<<r.parts.size()<<" area="<<area<<" perimeter="<<perimeter<<" hits="<<r.hits.size()<<" digest="<<digest<<"\n";
}
#ifndef REPLAY_LIBRARY
int main(int argc,char** argv){
    if(argc<3){std::cerr<<"native CASE preview|baseline [full] < sample.txt\n";return 2;}
    std::ios::sync_with_stdio(false);
    const int n=std::stoi(argv[1]);const std::string mode=argv[2];auto x=read_input(n,std::cin);
    auto t=std::chrono::steady_clock::now();auto r=replay(n,x,mode=="preview");
    auto ms=std::chrono::duration<double,std::milli>(std::chrono::steady_clock::now()-t).count();
    print_result(r,argc>=4&&std::string(argv[3])=="full");std::cout<<"milliseconds="<<ms<<"\n";
}
#endif


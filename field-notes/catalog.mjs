import { config } from "../frequency/config.mjs";
const list = document.getElementById("field-notes-catalog");
const status = document.getElementById("catalog-status");
function node(tag,text,cls) { const n=document.createElement(tag); if(text!==undefined)n.textContent=text; if(cls)n.className=cls; return n; }
function link(text,href,cls){const a=node("a",text,cls);a.href=href;return a;}
function render(row) {
  const a=node("article",undefined,"notes-catalog-card");
  a.id=row.slug;
  const kind={daily:"Field Note",weekly:"Field Note",monthly:"Monthly synthesis",quarterly:"Quarterly report"}[row.issue_type]||"Research";
  const date=new Intl.DateTimeFormat("en-US",{dateStyle:"long",timeZone:"America/New_York"}).format(new Date(row.published_at));
  a.append(node("p",kind+" · "+row.category+" · "+date,"eyebrow"),node("h3",row.title),node("p",row.subtitle,"section-intro"));
  for(const paragraph of row.preview.split(/\n\s*\n/).filter(Boolean)) a.append(node("p",paragraph));
  const actions=node("div",undefined,"hero-actions");
  actions.append(link("Read full member edition","../frequency/hub/?issue="+encodeURIComponent(row.slug),"button button-primary"),link("Request member access","../frequency/request/","text-link"));
  a.append(actions); return a;
}
async function boot(){
  try{
    const {createClient}=await import("https://esm.sh/@supabase/supabase-js@2.49.4");
    const client=createClient(config.url,config.publishableKey,{auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}});
    const {data,error}=await client.from("frequency_previews").select("slug,title,subtitle,category,preview,issue_type,published_at").order("published_at",{ascending:false}).order("slug",{ascending:true}).limit(100);
    if(error)throw error;
    list.replaceChildren(...data.map(render));
    status.textContent=data.length?"":"The research library is beginning a new chapter. The first edition will appear here after research and editorial validation.";
    if(location.hash){const target=document.getElementById(location.hash.slice(1));if(target)target.scrollIntoView();}
  }catch{status.textContent="The research catalog is temporarily unavailable. Please try again later.";}
}
boot();

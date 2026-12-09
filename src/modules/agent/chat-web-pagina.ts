// El visitante abre un enlace independiente. La sesión queda en su navegador y el servidor resuelve el hilo.
export const paginaChat = `<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Consulta inmobiliaria</title><style>body{max-width:42rem;margin:3rem auto;padding:0 1rem;font:1rem/1.5 system-ui;color:#162825}li{padding:.45rem}form{display:grid;gap:.6rem}textarea,button{font:inherit;padding:.65rem}button{justify-self:start}</style>
<main><h1>Consulta inmobiliaria</h1><ol id="historial" aria-live="polite"></ol><form><label for="texto">Tu mensaje</label>
<textarea id="texto" required maxlength="2000"></textarea><button>Enviar</button></form><p role="status"></p></main>
<script defer src="{{cliente}}"></script></html>`;

// El script se sirve bajo CSP de origen propio. Los mensajes se insertan siempre como texto.
export const scriptChat = `
const base = location.pathname.replace(/\\/$/, "");
const form = document.querySelector("form"), caja = document.querySelector("textarea"), estado = document.querySelector("[role=status]");
const key = "martina:"+base;
let token = localStorage.getItem(key), cursor = "0", pendiente, leyendo = false;
async function api(path, method="GET", data) {
  const res=await fetch(base+path,{method,headers:{"Content-Type":"application/json",...(token?{Authorization:"Bearer "+token}:{})},body:data?JSON.stringify(data):undefined});
  if(!res.ok) {const error=new Error((await res.json().catch(()=>({}))).error?.message || "No se pudo completar la consulta.");error.status=res.status;throw error;}
  return res.json();
}
async function leer(){
  if(leyendo||!token)return;leyendo=true;
  try{const {mensajes}=await api("/mensajes?desde="+cursor);
    for(const m of mensajes){const li=document.createElement("li");li.textContent=({lead:"Vos",agente_ia:"Martina",vendedor:"Equipo inmobiliario"}[m.rol])+": "+m.texto;document.querySelector("ol").append(li);cursor=m.id;}
  }catch(e){if(e.status===401){token=null;localStorage.removeItem(key);estado.textContent="Tu sesión venció. Tu próximo mensaje iniciará una conversación.";}else{estado.textContent="Reconectando al chat…";}}finally{leyendo=false;}
}
form.addEventListener("submit",async e=>{e.preventDefault();const texto=caja.value.trim();if(!texto)return;
  form.querySelector("button").disabled=true;
  try{if(!token){token=(await api("/sesion","POST")).token;localStorage.setItem(key,token);}
    if(!pendiente||pendiente.texto!==texto)pendiente={id:crypto.randomUUID(),texto};
    await api("/mensajes","POST",pendiente);pendiente=null;caja.value="";estado.textContent="Mensaje recibido.";await leer();
  }catch(e){estado.textContent=e.message;}finally{form.querySelector("button").disabled=false;}
});
void leer();setInterval(()=>{if(!document.hidden)void leer();},2000);
document.addEventListener("visibilitychange",()=>{if(!document.hidden)void leer();});
`;

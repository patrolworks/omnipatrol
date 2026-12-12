# /etc/profile.d: writes the Codex auth.json with OpenShell markers. No real token goes in here.
# No account_id: Codex looks that value up in the server list, and a marker is never there.
case "${CODEX_AUTH_ACCESS_TOKEN:-}" in
  openshell:resolve:*)
    if [ ! -e "$HOME/.codex/auth.json" ]; then
      mkdir -p "$HOME/.codex" && (umask 077; node -e '
const b=v=>Buffer.from(JSON.stringify(v)).toString("base64url"),n=Math.floor(Date.now()/1000);
const id=[b({alg:"none",typ:"JWT"}),b({iss:"https://auth.openai.com",aud:"codex",sub:"patrol",email:"patrol@example.com",iat:n,exp:n+3600}),"x"].join(".");
require("fs").writeFileSync(process.env.HOME+"/.codex/auth.json",JSON.stringify({auth_mode:"chatgptAuthTokens",OPENAI_API_KEY:null,tokens:{id_token:id,access_token:process.env.CODEX_AUTH_ACCESS_TOKEN,refresh_token:"",account_id:null},last_refresh:new Date().toISOString()}))') 2>/dev/null || true
    fi ;;
esac

#!/usr/bin/env bash
# scripts/vm.sh — uma VM (ou qualquer máquina Linux por SSH) como executor do orquestrador: o Claude continua aqui
# (tickets, documentos, repositórios, internet); a VM só roda o pesado (Maven) e devolve o resultado.
# Tudo por SSH (o alias de orquestrador.json → vm.host no ~/.ssh/config, por chave), sem porta nova e sem sudo; na VM,
# só no HOME. Desligado por padrão: orquestrador.json → "vm": { "host": "<alias>", "executor": true }.
#
#   scripts/vm.sh status                         conectada? JDK e Maven prontos?
#   scripts/vm.sh preparar                       copia daqui os JDKs (~/.jdks), o Maven e o settings.xml e grava o env.sh
#   scripts/vm.sh mvn <args do maven>            Maven na VM: espelha a pasta atual, roda lá e traz os target/ de volta.
#                                                É o que a fachada scripts/vm-fachada/mvn chama. Se a VM estiver fora
#                                                do ar ou o build falhar lá, roda aqui (o resultado nunca piora)
#   scripts/vm.sh exec <pasta> -- <comando>      espelha <pasta> na VM e roda <comando> lá (saída volta para cá)
#   scripts/vm.sh trazer <pasta> <caminho>       traz da VM um caminho do espelho de <pasta> (ex.: target/surefire-reports)
#   scripts/vm.sh subir <nome> [--porta P] -- <comando>   instância como unidade orq-<nome>
#   scripts/vm.sh parar|reiniciar <nome> · log <nome> [-n N] · lista
#   scripts/vm.sh tunel <porta>                  localhost:<porta> daqui passa a ser a porta da VM
#   scripts/vm.sh limpar [dias]                  apaga espelhos sem uso há mais de N dias (padrão 3)
#
# Ajustes: ORQ_VM_HOST (o alias; padrão: vm.host do orquestrador.json) · ORQ_VM_LOCAL=1 (força rodar aqui) ·
# orquestrador.json → vm.executor (true liga a fachada do mvn). Registro de cada execução: aprendizado/vm-executor.log.
set -uo pipefail
RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOST="${ORQ_VM_HOST:-$(node -e 'try{const c=require(process.argv[1]);process.stdout.write((c.vm&&c.vm.host)||"vm")}catch{process.stdout.write("vm")}' "$RAIZ/orquestrador.json" 2>/dev/null)}"
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=8 -o ServerAliveInterval=15 -o ServerAliveCountMax=3)
BASE='orq-vm'                                   # na VM: ~/orq-vm/{espelho,instancias,tmp}
LOG="$RAIZ/aprendizado/vm-executor.log"
CACHE="${XDG_RUNTIME_DIR:-/tmp}/orq-vm-$(id -u).ok"   # VM no ar há menos de 60 s: não testa de novo
MAVEN_V=3.9.9

erro() { echo "vm.sh: $*" >&2; }
registrar() { mkdir -p "$(dirname "$LOG")"; printf '%s\t%s\n' "$(date '+%F %T')" "$*" >>"$LOG"; }
remoto() { "${SSH[@]}" "$HOST" "$@"; }           # comando remoto já montado com printf %q
q() { printf '%q ' "$@"; }

ligado() {   # executor ligado no orquestrador.json (vm.executor === true) e não forçado para cá
  [[ "${ORQ_VM_LOCAL:-0}" == 1 ]] && return 1
  node -e 'const c=require(process.argv[1]);process.exit(c.vm&&c.vm.executor===true?0:1)' "$RAIZ/orquestrador.json" 2>/dev/null
}
VIGIA=''
no_ar() {    # conexão sob demanda: abre se estiver fechada e vigia enquanto este vm.sh roda
  "$RAIZ/scripts/vm-conexao.sh" conectar || return 1
  if [[ -z "$VIGIA" ]]; then "$RAIZ/scripts/vm-conexao.sh" vigiar-enquanto $$ </dev/null >/dev/null 2>&1 & VIGIA=$!; disown; fi
  return 0
}
espelho_de() { printf '%s/espelho/%s' "$BASE" "$(printf '%s' "$1" | sha1sum | cut -c1-12)"; }
enviar() {   # $1 pasta local → $2 caminho remoto (relativo ao HOME), só o que mudou; target/ nunca sobe
  remoto "mkdir -p $(q "$2")" || return 1
  rsync -az --delete -e "${SSH[*]}" --exclude 'target/' --exclude 'node_modules/' --exclude '.idea/' "$1/" "$HOST:$2/"
}
trazer_targets() {   # traz de volta todos os target/ do espelho remoto $1 para a pasta local $2
  rsync -az -e "${SSH[*]}" --include '*/' --include 'target/***' --include '**/target/***' --exclude '*' --prune-empty-dirs "$HOST:$1/" "$2/"
}
env_remoto() {   # PATH, JAVA_HOME (o mesmo JDK daqui, pelo nome da pasta) e o Maven copiados pelo preparar
  local jh=''
  [[ -n "${JAVA_HOME:-}" ]] && jh="\$HOME/.jdks/$(basename "$JAVA_HOME")"
  printf '. ~/%s/env.sh; ' "$BASE"
  [[ -n "$jh" ]] && printf '[ -x %s/bin/java ] && export JAVA_HOME=%s && export PATH="$JAVA_HOME/bin:$PATH"; ' "$jh" "$jh"
}

cmd_status() {
  if ! no_ar; then echo "VM $HOST: fora do ar (sem SSH)"; return 3; fi
  remoto "bash -lc 'echo \"VM \$(hostname) · \$(whoami) · carga \$(cut -d\" \" -f1 /proc/loadavg)\"; [ -f ~/$BASE/env.sh ] && . ~/$BASE/env.sh; printf \"java: %s\nmvn:  %s\n\" \"\$(java -version 2>&1 | head -1 || echo -)\" \"\$(mvn -v 2>/dev/null | head -1 || echo -)\"'"
  ligado && echo "executor: ligado" || echo "executor: desligado (orquestrador.json → vm.executor ou ORQ_VM_LOCAL=1)"
}

cmd_preparar() {
  no_ar || { erro "VM $HOST fora do ar"; return 3; }
  echo "pastas na VM"; remoto "mkdir -p ~/$BASE/espelho ~/$BASE/instancias ~/$BASE/tmp ~/.jdks ~/tools/bin ~/.m2 ~/.local/bin" || return 1
  echo "JDKs ($(ls ~/.jdks | tr '\n' ' '))"; rsync -a --info=stats1 -e "${SSH[*]}" ~/.jdks/ "$HOST:.jdks/" | tail -2
  echo "Maven $MAVEN_V"; rsync -a -e "${SSH[*]}" ~/tools/apache-maven-$MAVEN_V "$HOST:tools/" || return 1
  remoto "ln -sfn ~/tools/apache-maven-$MAVEN_V/bin/mvn ~/tools/bin/mvn; command -v python >/dev/null || ln -sf /usr/bin/python3 ~/.local/bin/python"
  if [[ -f ~/.m2/settings.xml ]]; then
    grep -qiE '<password>|<privateKey>' ~/.m2/settings.xml && { erro "settings.xml com senha: não copio"; return 1; }
    ssh -o BatchMode=yes "$HOST" "rm -f ~/.m2/settings.xml" && rsync -aL -e "${SSH[*]}" ~/.m2/settings.xml "$HOST:.m2/settings.xml" && echo "settings.xml"
    # o Maven 3.9 bloqueia repositório http:// (maven-default-http-blocker); um repositório interno por http falharia.
    # Aqui passa porque o ~/.m2 já tem tudo; na VM o cache começa vazio: libera o bloqueio só no settings da VM.
    remoto "grep -q maven-default-http-blocker ~/.m2/settings.xml || sed -i 's#<mirrors>#<mirrors><mirror><id>maven-default-http-blocker</id><mirrorOf>external:dummy:*</mirrorOf><url>http://0.0.0.0/</url><blocked>false</blocked></mirror>#' ~/.m2/settings.xml" \
      && echo "settings.xml da VM: repositório por http liberado"
  fi
  remoto "cat > ~/$BASE/env.sh" <<'EOF'
# ~/orq-vm/env.sh — ambiente do executor do orquestrador (gravado pelo scripts/vm.sh preparar). JDK padrão 17.
case ":$PATH:" in *":$HOME/tools/bin:"*) ;; *) PATH="$HOME/tools/bin:$HOME/.local/bin:$PATH" ;; esac
[ -z "${JAVA_HOME:-}" ] && JAVA_HOME="$(ls -d "$HOME"/.jdks/jdk-17* 2>/dev/null | sort -V | tail -1)"
export JAVA_HOME PATH="$JAVA_HOME/bin:$PATH" MAVEN_OPTS="${MAVEN_OPTS:--Xmx2g}"
jdk() { local d; d="$(ls -d "$HOME"/.jdks/jdk-"$1"* "$HOME"/.jdks/jdk"$1"u* 2>/dev/null | sort -V | tail -1)"; [ -n "$d" ] && export JAVA_HOME="$d" PATH="$d/bin:$PATH"; java -version 2>&1 | head -1; }
EOF
  rm -f "$CACHE"; cmd_status
}

cmd_mvn() {
  local pasta="$PWD" a i args=("$@") pesado=0 t0 rc
  for a in "$@"; do case "$a" in compile|test-compile|test|package|verify|install|integration-test) pesado=1 ;; esac; done
  for ((i = 0; i < ${#args[@]}; i++)); do   # -f/--file muda a pasta do projeto
    case "${args[i]}" in -f|--file) [[ -n "${args[i+1]:-}" ]] && pasta="$(cd "$(dirname "${args[i+1]}")" 2>/dev/null && pwd)" ;; esac
  done
  local real; real="$(PATH="$(printf '%s' "$PATH" | tr ':' '\n' | grep -v '/vm-fachada$' | paste -sd:)" command -v mvn)"
  local aqui=(exec "$real" "$@")
  [[ -n "$real" ]] || { erro "não achei o mvn de verdade no PATH"; return 127; }
  ((pesado)) && ligado && no_ar && [[ -f "$pasta/pom.xml" ]] || "${aqui[@]}"
  # caminhos absolutos daqui nos argumentos: a pasta do projeto vira o espelho; settings vão junto; o resto não dá na VM
  local esp; esp="$(espelho_de "$pasta")"
  local rargs=() prox=''
  for a in "$@"; do
    if [[ -n "$prox" ]]; then
      remoto "mkdir -p ~/$BASE/tmp" && rsync -a -e "${SSH[*]}" "$a" "$HOST:$BASE/tmp/$(basename "$a")" || "${aqui[@]}"
      rargs+=("\$HOME/$BASE/tmp/$(basename "$a")"); prox=''; continue
    fi
    case "$a" in
      -s|--settings|-gs|--global-settings) rargs+=("$a"); prox=1 ;;
      "$pasta"/*) rargs+=("\$HOME/$esp/${a#"$pasta"/}") ;;
      /*) registrar "mvn local (caminho fora do projeto: $a) · $pasta"; "${aqui[@]}" ;;
      *) rargs+=("$a") ;;
    esac
  done
  t0=$(date +%s)
  echo "[orq→VM] mvn $* · espelhando $(basename "$pasta") na $HOST" >&2
  enviar "$pasta" "$esp" || { registrar "mvn local (espelho falhou) · $pasta"; "${aqui[@]}"; }
  # aspas: os argumentos já vêm escapados um a um; $HOME do espelho expande lá
  local linha="" x; for x in "${rargs[@]}"; do case "$x" in \$HOME/*) linha+="\"$x\" " ;; *) linha+="$(q "$x")" ;; esac; done
  remoto "$(env_remoto)cd ~/$esp && mvn $linha"; rc=$?
  if ((rc == 255)) && "$RAIZ/scripts/vm-conexao.sh" conectar; then   # 255 = o SSH caiu no meio: reconecta e roda de novo lá
    registrar "mvn VM: SSH caiu no meio, reconectei e repito · $(basename "$pasta") · $*"
    echo "[orq→VM] a conexão caiu no meio: reconectei, repetindo na VM" >&2
    enviar "$pasta" "$esp" && { remoto "$(env_remoto)cd ~/$esp && mvn $linha"; rc=$?; }
  fi
  for a in "$@"; do [[ "$a" == clean ]] && find "$pasta" -type d -name target -prune -exec rm -rf {} + 2>/dev/null; done
  trazer_targets "$esp" "$pasta" || erro "não consegui trazer os target/ de volta"
  if ((rc == 0)); then registrar "mvn VM ok $(( $(date +%s) - t0 ))s · $(basename "$pasta") · $*"; echo "[orq→VM] ok em $(( $(date +%s) - t0 )) s" >&2; return 0; fi
  # falhou na VM: roda aqui (o resultado vale o que valeria antes); a diferença fica no registro para aprender
  registrar "mvn VM falhou rc=$rc $(( $(date +%s) - t0 ))s · $(basename "$pasta") · $* · rodando aqui"
  echo "[orq→VM] falhou na VM (rc $rc): rodando aqui para conferir" >&2
  "${aqui[@]}"
}

cmd_exec() {
  local pasta="${1:-}"; shift || true; [[ "${1:-}" == -- ]] && shift
  [[ -d "$pasta" && $# -gt 0 ]] || { erro "uso: exec <pasta> -- <comando>"; return 2; }
  pasta="$(cd "$pasta" && pwd)"; no_ar || { erro "VM $HOST fora do ar"; return 3; }
  local esp; esp="$(espelho_de "$pasta")"
  enviar "$pasta" "$esp" || return 1
  remoto "$(env_remoto)cd ~/$esp && $(q "$@")"; local rc=$?
  if ((rc == 255)); then   # o SSH caiu no meio: o comando lá morreu junto; não repito sozinho (pode não ser repetível)
    registrar "exec VM: SSH caiu no meio · $(basename "$pasta") · $*"
    if "$RAIZ/scripts/vm-conexao.sh" conectar; then erro "a conexão caiu no meio e o comando parou; já reconectei: rode de novo (para coisa longa, use 'subir', que não morre com a queda)"
    else erro "a conexão caiu no meio e não voltou"; fi
  fi
  return $rc
}
cmd_trazer() {
  local pasta; pasta="$(cd "${1:?uso: trazer <pasta> <caminho>}" && pwd)"; local rel="${2:?uso: trazer <pasta> <caminho>}"
  [[ "$rel" != /* && "$rel" != *..* ]] || { erro "caminho relativo à pasta, sem ..: $rel"; return 2; }
  mkdir -p "$pasta/$(dirname "$rel")" && rsync -az -e "${SSH[*]}" "$HOST:$(espelho_de "$pasta")/$rel" "$pasta/$(dirname "$rel")/"
}

nome_ok() { [[ "$1" =~ ^[a-z0-9][a-z0-9-]{1,40}$ ]] || { erro "nome de instância inválido: $1 (minúsculas, números e -)"; return 2; }; }
cmd_subir() {
  local nome="${1:-}"; shift || true; nome_ok "$nome" || return 2
  local porta=''
  while (($#)); do case "$1" in --porta) porta="$2"; shift 2 ;; --) shift; break ;; *) break ;; esac; done
  (($#)) || { erro "uso: subir <nome> [--porta P] -- <comando>"; return 2; }
  no_ar || { erro "VM $HOST fora do ar"; return 3; }
  local dir="$BASE/instancias/$nome"
  remoto "mkdir -p ~/$dir && umask 077 && : > ~/$dir/env" || return 1
  remoto "systemctl --user reset-failed orq-$nome 2>/dev/null; . ~/$BASE/env.sh; systemd-run --user --unit=orq-$nome --collect -p EnvironmentFile=\$HOME/$dir/env -p WorkingDirectory=\$HOME/$dir --setenv=PATH=\"\$PATH\" --setenv=JAVA_HOME=\"\$JAVA_HOME\" $(q "$@")" || return 1
  [[ -n "$porta" ]] && echo "porta $porta na VM: scripts/vm.sh tunel $porta para chegar daqui"
  registrar "subir orq-$nome · $*"
}
cmd_lista() {
  remoto "systemctl --user list-units 'orq-*' --all --no-legend --plain | awk '{print \$1, \$3, \$4}'; echo; ss -ltnpH 2>/dev/null | awk '{print \"porta\", \$4, \$6}' | grep -v '127.0.0.53' || true"
}
cmd_unidade() {   # parar | reiniciar | log
  local acao="$1" nome="${2:-}"; nome_ok "$nome" || return 2
  case "$acao" in
    parar) remoto "systemctl --user stop orq-$nome" && registrar "parar orq-$nome" ;;
    reiniciar) remoto "systemctl --user restart orq-$nome" && registrar "reiniciar orq-$nome" ;;
    log) local n=200; [[ "${3:-}" == -n ]] && n="${4:-200}"; [[ "$n" =~ ^[0-9]+$ ]] || n=200
         remoto "journalctl --user -u orq-$nome -n $n --no-pager -o short-iso" ;;
  esac
}
cmd_tunel() {
  local p="${1:-}"; [[ "$p" =~ ^[0-9]{2,5}$ ]] || { erro "uso: tunel <porta>"; return 2; }
  ssh -O forward -L "$p:localhost:$p" "$HOST" && echo "localhost:$p → $HOST:$p (desfazer: ssh -O cancel -L $p:localhost:$p $HOST)"
}
cmd_limpar() {
  local d="${1:-3}"; [[ "$d" =~ ^[0-9]+$ ]] || d=3
  remoto "find ~/$BASE/espelho -mindepth 1 -maxdepth 1 -type d -mtime +$d -exec rm -rf {} + ; du -sh ~/$BASE/espelho 2>/dev/null"
}

case "${1:-}" in
  status) cmd_status ;;
  preparar) cmd_preparar ;;
  mvn) shift; cmd_mvn "$@" ;;
  exec) shift; cmd_exec "$@" ;;
  trazer) shift; cmd_trazer "$@" ;;
  subir) shift; cmd_subir "$@" ;;
  lista) cmd_lista ;;
  parar|reiniciar|log) cmd_unidade "$@" ;;
  tunel) shift; cmd_tunel "$@" ;;
  limpar) shift; cmd_limpar "$@" ;;
  *) sed -n '2,22p' "$0" ;;
esac

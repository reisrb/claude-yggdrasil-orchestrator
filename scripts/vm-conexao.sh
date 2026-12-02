#!/usr/bin/env bash
# scripts/vm-conexao.sh — conexão SSH com a VM (alias em orquestrador.json → vm.host) SOB DEMANDA: a VM fica conectada
# só quando alguém vai usar; sem atividade, a conexão fecha sozinha.
#   - Ninguém mantém a VM ligada o tempo todo: o ControlMaster que este script abre fecha sozinho depois de OCIOSO
#     sem uso (ControlPersist).
#   - Quem vai rodar algo na VM (vm.sh mvn/exec/subir/preparar...) chama `conectar` antes e `vigiar-enquanto <pid>`
#     durante: enquanto o processo vive, testa a cada INTERVALO s e reabre se cair ou travar. Acabou o processo, sai.
# Só entra por chave (BatchMode); nunca pede senha. Quedas e voltas: aprendizado/vm-conexao.log.
#
#   scripts/vm-conexao.sh conectar             abre (ou confere) a conexão; rc 0 se a VM responde
#   scripts/vm-conexao.sh vigiar-enquanto PID  reconecta enquanto o processo PID existir
#   scripts/vm-conexao.sh desconectar          fecha a conexão agora
#   scripts/vm-conexao.sh status               conexão e as últimas linhas do registro
set -uo pipefail
RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOST="${ORQ_VM_HOST:-$(node -e 'try{const c=require(process.argv[1]);process.stdout.write((c.vm&&c.vm.host)||"vm")}catch{process.stdout.write("vm")}' "$RAIZ/orquestrador.json" 2>/dev/null)}"
INTERVALO="${ORQ_VM_INTERVALO:-15}"
OCIOSO="${ORQ_VM_OCIOSO:-15m}"
LOG="$RAIZ/aprendizado/vm-conexao.log"
OPTS=(-o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=3)

registrar() { mkdir -p "$(dirname "$LOG")"; printf '%s\t%s\n' "$(date '+%F %T')" "$*" >>"$LOG"; }
master_ok() { ssh -O check "$HOST" >/dev/null 2>&1; }
responde() { timeout 20 ssh "${OPTS[@]}" "$HOST" true >/dev/null 2>&1; }

abrir() {   # master em segundo plano (com os túneis do ~/.ssh/config), fecha sozinho após OCIOSO sem uso
  ssh -O exit "$HOST" >/dev/null 2>&1
  timeout 40 ssh -fN "${OPTS[@]}" -o ControlMaster=yes -o "ControlPersist=$OCIOSO" -o ExitOnForwardFailure=no "$HOST" >/dev/null 2>&1
  master_ok && responde
}

conectar() {
  master_ok && responde && return 0
  local t0; t0=$(date +%s)
  local i; for i in 1 2 3; do
    if abrir; then registrar "conectou (sob demanda, $(( $(date +%s) - t0 ))s, tentativa $i)"; return 0; fi
    sleep 3
  done
  registrar "não conectou depois de 3 tentativas"; return 1
}

vigiar_enquanto() {
  local pid="$1" caiu=0 desde=0
  [[ "$pid" =~ ^[0-9]+$ ]] || { echo "uso: vigiar-enquanto <pid>" >&2; return 2; }
  while kill -0 "$pid" 2>/dev/null; do
    sleep "$INTERVALO"
    kill -0 "$pid" 2>/dev/null || break
    if master_ok && responde; then
      (( caiu )) && { registrar "voltou depois de $(( $(date +%s) - desde ))s"; caiu=0; }
    else
      (( caiu )) || { caiu=1; desde=$(date +%s); registrar "caiu durante uso (pid $pid): $(master_ok && echo 'master travado' || echo 'sem master'); reabrindo"; }
      abrir && { registrar "voltou depois de $(( $(date +%s) - desde ))s"; caiu=0; }
    fi
  done
}

case "${1:-status}" in
  conectar) conectar ;;
  vigiar-enquanto) vigiar_enquanto "${2:-}" ;;
  desconectar) ssh -O exit "$HOST" 2>&1 ;;
  status)
    master_ok && echo "conexão: aberta (fecha sozinha após $OCIOSO sem uso)" || echo "conexão: fechada (abre quando algo for rodar na VM)"
    [[ -f "$LOG" ]] && { echo "últimas:"; tail -5 "$LOG"; } ;;
  *) sed -n 2,14p "$0"; exit 2 ;;
esac

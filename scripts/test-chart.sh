#!/usr/bin/env bash
# Chart checks: render with helm template and assert on the output.
# Run from anywhere; reused by CI.
set -euo pipefail
cd "$(dirname "$0")/.."

render() { helm template renovate-mcp chart --namespace renovate-mcp "$@"; }
has() { grep -qF -- "$2" <<<"$1" || { echo "missing: $2"; exit 1; }; }
lacks() { if grep -qF -- "$2" <<<"$1"; then echo "unexpected: $2"; exit 1; fi; }
rejects() { if render "$@" >/dev/null 2>&1; then echo "accepted invalid values: $*"; exit 1; fi; }

base=(--set config.platform=github --set existingSecret=renovate-mcp)
helm lint chart "${base[@]}"
out=$(render "${base[@]}")
app=$(grep -m1 '^appVersion:' chart/Chart.yaml | awk '{print $2}' | tr -d '"')
has "$out" "image: \"ghcr.io/tibuntu/renovate-mcp:$app\""
has "$out" 'name: RENOVATE_PLATFORM'
has "$out" 'value: "github"'
has "$out" 'name: RENOVATE_MCP_ALLOWED_REPOS'
has "$out" "value: '[]'"
has "$out" 'name: RENOVATE_MCP_MAX_CONCURRENT_RUNS'
# secretRef specifically (metadata.name is also renovate-mcp)
grep -A1 'secretRef:' <<<"$out" | grep -qF 'name: renovate-mcp' || { echo "missing: envFrom secretRef renovate-mcp"; exit 1; }
has "$out" 'path: /healthz'
has "$out" 'path: /readyz'
has "$out" 'readOnlyRootFilesystem: true'
has "$out" 'runAsNonRoot: true'
has "$out" 'allowPrivilegeEscalation: false'
has "$out" 'type: RuntimeDefault'
has "$out" 'automountServiceAccountToken: false'
has "$out" 'sizeLimit: 2Gi'
lacks "$out" 'RENOVATE_MCP_ALLOW_UNAUTHENTICATED'
lacks "$out" 'RENOVATE_ENDPOINT'
lacks "$out" 'kind: Ingress'
lacks "$out" 'kind: NetworkPolicy'
lacks "$out" 'forge-ca'

out=$(render --set config.platform=gitlab --set config.allowUnauthenticated=true \
  --set config.endpoint=https://gitlab.example.com/api/v4/ \
  --set-json 'config.allowedRepos=["acme/*","null","123"]' \
  --set-json 'config.allowedHosts=["mcp.example.com"]' --set image.tag=3.1.0)
has "$out" 'image: "ghcr.io/tibuntu/renovate-mcp:3.1.0"'
has "$out" 'name: RENOVATE_MCP_ALLOW_UNAUTHENTICATED'
has "$out" 'name: RENOVATE_ENDPOINT'
has "$out" "value: '[\"acme/*\",\"null\",\"123\"]'"
has "$out" "value: '[\"mcp.example.com\"]'"
lacks "$out" 'secretRef'

rejects                                                    # config.platform missing
rejects --set config.platform=bogus --set existingSecret=x
rejects --set config.platform=github                       # neither secret nor allowUnauthenticated
rejects "${base[@]}" --set config.token=abc                # unknown key
rejects "${base[@]}" --set bogus=1
rejects "${base[@]}" --set config.allowedRepos=null
rejects "${base[@]}" --set config=null
rejects "${base[@]}" --set config.maxConcurrentRuns=0
rejects "${base[@]}" --set config.endpoint=http://gitlab.example.com/api/v4/
rejects "${base[@]}" --set replicaCount=0
out=$(render "${base[@]}" --set ingress.enabled=true --set ingress.className=nginx \
  --set-json 'ingress.hosts=[{"host":"mcp.example.com","paths":[{"path":"/","pathType":"Prefix"}]}]' \
  --set-json 'ingress.annotations={"nginx.ingress.kubernetes.io/proxy-read-timeout":"900"}')
has "$out" 'kind: Ingress'
has "$out" 'host: "mcp.example.com"'
has "$out" 'ingressClassName: nginx'
has "$out" 'proxy-read-timeout: "900"'
rejects "${base[@]}" --set ingress.enabled=true

out=$(render "${base[@]}" --set networkPolicy.enabled=true \
  --set-json 'networkPolicy.extraEgress=[{"to":[{"ipBlock":{"cidr":"10.20.0.5/32"}}]}]')
has "$out" 'kind: NetworkPolicy'
has "$out" '- Egress'
lacks "$out" '- Ingress'
has "$out" 'cidr: 0.0.0.0/0'
for cidr in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 100.64.0.0/10; do has "$out" "- $cidr"; done
has "$out" 'port: 53'
has "$out" 'cidr: 10.20.0.5/32'
out=$(render "${base[@]}" \
  --set-json 'extraVolumes=[{"name":"forge-ca","configMap":{"name":"forge-ca"}}]' \
  --set-json 'extraVolumeMounts=[{"name":"forge-ca","mountPath":"/etc/forge-ca","readOnly":true}]' \
  --set-json 'extraEnv=[{"name":"GIT_SSL_CAINFO","value":"/etc/forge-ca/ca.pem"}]')
has "$out" 'mountPath: /etc/forge-ca'
has "$out" 'configMap:'
has "$out" 'name: forge-ca'
has "$out" 'name: GIT_SSL_CAINFO'
has "$out" 'mountPath: /tmp'
has "$out" 'sizeLimit: 2Gi'
out=$(render "${base[@]}" --set-json 'extraVolumes=[{"name":"only-volume","emptyDir":{}}]')
has "$out" 'name: only-volume'
has "$out" 'mountPath: /tmp'
rejects "${base[@]}" --set extraVolumes=null
rejects "${base[@]}" --set extraVolumeMounts=null
rejects "${base[@]}" --set-json 'extraVolumes=["x"]'
echo "chart checks passed"

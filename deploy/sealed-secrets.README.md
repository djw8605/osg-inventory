# Secrets for OSG Inventory

Create these in the target namespace and seal them with the cluster's certificate
(`tiger-cert.pem` in tiger-osg-config), as described in that repo's README. Replace
`NAMESPACE` with the namespace you deploy into.

## Deploy key for tiger-osg-config (read-only)

Add the public half as a read-only deploy key on `opensciencegrid/tiger-osg-config`.

```bash
ssh-keygen -t ed25519 -N '' -C osg-inventory -f osg-inventory-deploy-key
kubectl create secret generic osg-inventory-deploy-key --namespace NAMESPACE --dry-run=client \
  --from-file=identity=osg-inventory-deploy-key -o json \
  | kubeseal -o yaml --cert tiger-cert.pem > osg-inventory-deploy-key.sealed.yaml
```

## NRP LLM token

Create a token at https://nrp.ai (LLM API access must be enabled for your namespace).

```bash
printf '%s' "$NRP_API_KEY" | kubectl create secret generic osg-inventory-nrp --namespace NAMESPACE \
  --dry-run=client --from-file=token=/dev/stdin -o json \
  | kubeseal -o yaml --cert tiger-cert.pem > osg-inventory-nrp.sealed.yaml
```

## oauth2-proxy (CILogon client)

Register an OIDC client at https://cilogon.org/oauth2/register with the redirect URL
`https://CHANGE-ME.osg-htc.org/oauth2/callback` and the scopes `openid email org.cilogon.userinfo`.
`allowed_groups` checks the `groups` claim, which CILogon only sends once the client is given one
in COmanage (a claim named `groups`, source Groups, as a JSON array). Without it every login is
refused, members of the group included.

```bash
kubectl create secret generic osg-inventory-oauth2 --namespace NAMESPACE --dry-run=client \
  --from-literal=client-id="$CLIENT_ID" \
  --from-literal=client-secret="$CLIENT_SECRET" \
  --from-literal=cookie-secret="$(openssl rand -base64 32 | head -c 32)" -o json \
  | kubeseal -o yaml --cert tiger-cert.pem > osg-inventory-oauth2.sealed.yaml
```

## Backup bucket (optional)

Credentials for the S3-compatible bucket that `BACKUP_S3_URL` names. The key needs to write
objects under the configured prefix; it does not need to list or delete. Use a bucket that is not
hosted on tiger.

```bash
kubectl create secret generic osg-inventory-backup --namespace NAMESPACE --dry-run=client \
  --from-literal=access-key-id="$ACCESS_KEY_ID" \
  --from-literal=secret-access-key="$SECRET_ACCESS_KEY" -o json \
  | kubeseal -o yaml --cert tiger-cert.pem > osg-inventory-backup.sealed.yaml
```

## Network egress

osgdev denies all pod traffic unless a policy allows it, so [`networkpolicy.yaml`](networkpolicy.yaml)
opens what the worker needs: SSH (22) and HTTPS (443) to public IPv4 addresses, plus DNS. That covers:

- `github.com:22` (git over SSH)
- `ellm.nrp-nautilus.io:443` (NRP LLM API)
- the container registries the inventoried images live in (hub.opensciencegrid.org,
  docker.io, quay.io, ghcr.io, docker.elastic.co, registry.developers.crunchydata.com, ...)
- Helm chart repositories referenced by HelmReleases (see `config/inventory.yaml`; all HTTPS or OCI)

Policies cannot name hosts, so a new destination on another port (a registry on :5000, a chart
repository over plain HTTP) needs that port added to the `osg-inventory-egress` policy.

Services that run on tiger itself are the exception. From inside the cluster, a tiger
LoadBalancer address is translated to the serving pods' own `10.x` addresses, which the
public-address rule excludes on purpose. So OSG's Harbor (`hub.opensciencegrid.org`,
`hub.osg-htc.org`: the `osg` namespace's Traefik) and the S3 storage its downloads redirect to
(`s3.harbor.chtc.io`: Rook's object gateway in `rook-ceph-raddus`) each have a rule naming those
pods. Without them the first sync hangs on every chart from Harbor. A new destination hosted on
tiger needs a rule like these.

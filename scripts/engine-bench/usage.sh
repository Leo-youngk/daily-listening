#!/bin/bash
# Account-wide free-plan usage for today (UTC): DO SQL rows, DO requests and duration, D1 rows, Worker requests.
source /root/.dl-secrets.env
D=$(date -u +%F)
Q='{"query":"query($a:String!,$d:Date!){viewer{accounts(filter:{accountTag:$a}){durableObjectsPeriodicGroups(limit:20,filter:{date:$d}){sum{rowsRead rowsWritten activeTime} dimensions{namespaceId}} durableObjectsInvocationsAdaptiveGroups(limit:50,filter:{date:$d}){sum{requests errors} dimensions{namespaceId}} d1AnalyticsAdaptiveGroups(limit:20,filter:{date:$d}){sum{rowsRead rowsWritten}} workersInvocationsAdaptive(limit:50,filter:{date:$d}){sum{requests}}}}}","variables":{"a":"'$CLOUDFLARE_ACCOUNT_ID'","d":"'$D'"}}'
curl -s https://api.cloudflare.com/client/v4/graphql -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "Content-Type: application/json" -d "$Q" | python3 -c "
import sys,json
d=json.load(sys.stdin)
if d.get('errors'): print(d['errors']); sys.exit()
a=d['data']['viewer']['accounts'][0]
do=a['durableObjectsPeriodicGroups']
ours={'71a23054000f416f8ac75de4ca51da87':'EpisodeEngine','f57b2737a2e14e518013b7b64547d8e5':'ProviderGate'}
tw=sum(x['sum']['rowsWritten'] for x in do); tr=sum(x['sum']['rowsRead'] for x in do)
gbs=sum(x['sum']['activeTime'] for x in do)/1e6*0.125
req=sum(x['sum']['requests'] for x in a['durableObjectsInvocationsAdaptiveGroups'])
print('DO rows written (account) %d / 100000, read %d / 5000000' % (tw, tr))
print('DO requests (account) %d / 100000, duration %.0f / 13000 GB-s' % (req, gbs))
for x in do:
  if x['dimensions']['namespaceId'] in ours: print('  ', ours[x['dimensions']['namespaceId']], x['sum'])
for x in a['durableObjectsInvocationsAdaptiveGroups']:
  if x['dimensions']['namespaceId'] in ours: print('  ', ours[x['dimensions']['namespaceId']], 'requests', x['sum'])
print('D1 rows written', sum(x['sum']['rowsWritten'] for x in a['d1AnalyticsAdaptiveGroups']), 'read', sum(x['sum']['rowsRead'] for x in a['d1AnalyticsAdaptiveGroups']))
print('Workers requests (account)', sum(x['sum']['requests'] for x in a['workersInvocationsAdaptive']), '/ 100000')
"

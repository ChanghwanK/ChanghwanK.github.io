---
title: "파드 하나의 종료가 메시 전체 Envoy에 반영되기까지"
subtitle: "엔드포인트 목록이 전파되는 경로와 preStop 대기"
description: "파드 하나의 종료가 istiod를 거쳐 Envoy의 worker thread에 반영되기까지의 경로와, 모든 Envoy가 동시에 바뀌지 않는 이유"
date: 2026-12-30
status: writing
thumbnail: ./thumbnail.png
---

`kubectl delete pod`를 실행하면 터미널은 파드가 삭제되었다고 답한다. 명령을 실행한 사람이 보기에는 그 순간 파드가 삭제되어 사라지고, 조금 뒤 목록을 다시 조회해 보면 그 파드는 정말로 보이지 않는다.

하지만 서비스 메시 안에서는 그렇지 않다. Istio의 sidecar 모드에서 요청을 어느 파드로 보낼지는 클라이언트 파드마다 sidecar로 붙어 있는 Envoy가 정한다. Envoy는 컨트롤 플레인인 istiod가 보내 준 엔드포인트 목록을 보고 고르기 때문에, 새 목록을 받기 전까지는 종료 중인 파드에도 요청을 보낸다. 그래서 같은 시각에도 목록을 이미 바꾼 Envoy와 아직 바꾸지 못한 Envoy가 함께 있게 된다. 그 사이에 파드가 먼저 종료되면, 아직 목록을 바꾸지 못한 Envoy가 보낸 요청은 실패할 수 있다.

그렇다면 파드의 종료가 메시의 모든 Envoy에 반영되는 순간은 언제일까? 이 글은 Istio 1.31의 sidecar 모드와 단일 클러스터를 기준으로, reviews라는 서비스의 파드 하나가 종료될 때 그 변화가 전달되는 경로를 처음부터 끝까지 따라가며 이 질문에 답한다. 변화는 쿠버네티스의 EndpointSlice에서 시작해 istiod와 pilot-agent를 거쳐 Envoy의 worker thread에 도착한다. 단계마다 쓰이는 필드와 환경 변수의 목록은 [이전 글](/2026-10-04-istio-xds-endpoint-propagation/)에 정리해 두었다. 공식 문서에서 설명을 찾지 못한 동작은 Istio 1.31과 그 버전이 쓰는 Envoy의 코드에서 확인했다. 전체 경로를 먼저 그리면 다음과 같고, 그림에 나오는 이름은 그 단계에 이르렀을 때 하나씩 설명한다.

```mermaid
flowchart LR
  ES["EndpointSlice"] --> I["istiod<br/>debounce, push 큐"] --> AG["pilot-agent"] --> M["Envoy<br/>main thread"] --> WK["Envoy<br/>worker thread"]
```

## 파드 삭제와 엔드포인트의 상태

삭제 요청이 들어와도 파드의 주소는 바로 지워지지 않는다. istiod는 [EndpointSlice](https://kubernetes.io/docs/concepts/services-networking/endpoint-slices/#conditions)를 보고 서비스에 속한 파드의 주소를 파악하는데, 이 주소는 파드가 종료를 마친 뒤에야 EndpointSlice에서 빠진다. 삭제 요청 직후에는 주소가 그대로 남은 채 상태만 다음과 같이 바뀐다.

```yaml
endpoints:
- addresses: ["10.0.1.12"]
  conditions:
    ready: false        # true에서 바뀜
    serving: true       # 아직 요청을 처리할 수 있음
    terminating: true   # false에서 바뀜
```

상태를 셋으로 나눈 이유는 종료 중인 파드라고 해서 곧바로 요청을 처리하지 못하는 것은 아니기 때문이다. 쿠버네티스는 요청을 처리할 수 있는지를 `serving`으로, 종료 중인지를 `terminating`으로 표시하고, 요청을 처리할 수 있으면서 종료 중이 아닐 때만 `ready`를 true로 둔다. `ready` 하나만 있다면 아직 준비되지 않은 파드와, 종료 중이지만 요청은 처리할 수 있는 파드를 구분할 수 없다. 이 구분은 서비스의 모든 파드가 종료 중일 때 필요하다. 쿠버네티스 문서는 이런 경우 kube-proxy 같은 프록시가 `serving`이 true인 엔드포인트로 요청을 보낼 수도 있다고 설명한다.

istiod는 이 변화를 주기적으로 조회하지 않고, 쿠버네티스 API를 watch하고 있다가 바뀔 때마다 받는다. 서비스와 엔드포인트의 목록은 istiod의 메모리에 늘 올라와 있어서, 변화가 들어오면 해당하는 서비스의 목록만 고치면 된다. EndpointSlice만으로는 파드의 라벨이나 service account를 알 수 없기 때문에, istiod는 파드의 정보도 함께 읽어 엔드포인트마다 붙여 둔다. 이때 파드가 떠 있는 존(zone)도 함께 기록하는데, 이 정보는 Envoy에 보낼 목록을 만들 때 다시 쓰인다.

결국 명령은 한 번 실행했지만 Envoy의 목록에 영향을 주는 변화는 엔드포인트가 종료 중으로 바뀌는 것과 주소가 EndpointSlice에서 빠지는 것, 두 번이다. 주소가 빠지는 것은 파드가 이미 사라진 뒤이므로, 새 요청을 제때 멈추려면 종료 중으로 바뀌었다는 사실이 먼저 Envoy까지 전달되어야 한다.

### 종료 중인 엔드포인트를 빼는 이유

엔드포인트가 종료 중으로 바뀌면 istiod는 이 사실을 Envoy에 어떻게 전달해야 할까? 엔드포인트를 목록에서 뺄 수도 있고, 목록에 남겨 두고 요청을 보내지 말라는 상태를 붙일 수도 있다. Envoy가 받는 목록에는 엔드포인트마다 [상태를 적는 필드](https://www.envoyproxy.io/docs/envoy/latest/api-v3/config/core/v3/health_check.proto#envoy-v3-api-enum-config-core-v3-healthstatus)가 있어 두 방법 모두 가능하다.

아직 준비되지 않은 파드에는 상태를 붙인다. Istio 1.31은 기본적으로 readiness probe에 실패한 파드를 목록에서 빼지 않고 UNHEALTHY로 표시해 보낸다.[^1] Envoy는 이 엔드포인트로 요청을 보내지 않지만, 전체 엔드포인트 중 정상인 것이 얼마나 되는지는 알 수 있게 된다. locality failover로 존마다 우선순위를 정해 둔 서비스에서 이 비율이 떨어지면, Envoy는 요청의 일부를 [다음 순위의 존으로 넘긴다](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/load_balancing/priority).

정상 비율이 쓰이는 곳은 하나 더 있다. Envoy는 정상 비율이 기준보다 낮아지면 상태를 무시하고 모든 엔드포인트에 요청을 나누어 보낸다. 이 기준을 [panic threshold](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/load_balancing/panic_threshold)라고 하며, Envoy의 기본값은 50%다. 남은 소수의 엔드포인트에 요청이 몰려 장애가 번지는 것을 막는 장치지만, 준비되지 않은 엔드포인트가 목록에 있으면 그곳으로도 요청이 가게 된다. 그래서 Istio 1.31은 따로 설정하지 않는 한 이 기준을 0%로 낮추어 기능을 꺼 둔다.

반면 종료 중인 파드는 상태를 붙이지 않고 목록에서 뺀다. 1.25부터는 준비되지 않은 파드를 보내도록 설정해도 종료 중인 파드는 빠진다.[^2] 종료 중인 파드까지 UNHEALTHY로 표시하면 정상적인 배포가 장애처럼 보이기 때문이다. 존마다 파드가 1개씩 있는 서비스를 새 버전으로 교체하면 한 존에 새 파드와 종료 중인 파드가 잠시 함께 있게 되는데, 둘을 모두 세면 그 존의 정상 비율이 50%로 떨어진다. 새 파드가 그 존의 요청을 모두 처리할 수 있는데도 일부가 다른 존으로 넘어갈 수 있는 것이다. 다만 persistent session을 쓰는 서비스와, `publishNotReadyAddresses`를 켜서 `ready`가 항상 true인 서비스는 예외로 종료 중에도 목록에 남는다.

이렇게 종료 중인 파드는 그 사실이 istiod에 전해지는 대로 목록에서 빠진다. 서비스의 모든 파드가 종료 중이어도 예외를 두지 않기 때문에, 그때는 목록이 비어 요청을 보낼 곳이 없어진다. 나중에 파드가 완전히 사라져 두 번째 변화가 들어오면, 이 파드에 관해서는 같은 내용의 목록을 한 번 더 보낼 뿐이다. 그러니 이제부터 따라갈 것은 종료 중으로 바뀐 직후에 만들어지는 목록이다.

## 변화를 모아서 보내는 istiod

istiod는 엔드포인트가 바뀌어도 새 목록을 바로 보내지 않는다. replica가 20개인 Deployment를 롤링 업데이트하면 파드가 교체될 때마다 EndpointSlice 이벤트가 들어온다. 그때마다 목록을 다시 만들어 보내면 대부분은 곧바로 다음 목록에 덮어쓰인다. 그래서 istiod는 이벤트를 잠시 모았다가 한 번에 보내며, 이 동작을 debounce라고 한다.

기다리는 시간은 이벤트가 얼마나 이어지는지에 따라 달라진다. istiod는 새로운 이벤트가 100ms 동안 없으면 모은 변화를 보낸다. 예를 들어 이벤트가 0ms, 60ms, 120ms에 하나씩 들어왔다면, 마지막 이벤트에서 100ms가 지난 220ms에 세 변화를 한 번에 보낸다. 하지만 이 조건만 있으면 이벤트가 끊이지 않는 동안 아무것도 보내지 못하기 때문에, 기다린 시간이 10초가 되면 그때까지 모인 변화를 보낸다. 두 값은 바꿀 수 있는 기본값이고,[^3] 앞선 push의 준비가 끝나지 않았으면 10초가 지나도 더 기다린다. istiod는 변화를 서비스마다 따로 모으지 않으므로, 다른 서비스의 이벤트가 이어져도 기다리는 시간은 함께 늘어난다. 파드 하나를 지웠을 때는 100ms면 끝날 기다림이 배포가 몰리는 시간대에는 10초까지 길어질 수 있는 것이다.

모은 변화가 무엇이냐에 따라 istiod가 다시 만드는 설정도 달라진다. Envoy가 받는 설정에는 엔드포인트 목록만 있는 것이 아니다. 어느 주소와 포트로 온 요청을 받을지 정하는 listener, 요청을 어디로 보낼지 정하는 route, 요청을 받을 서비스를 나타내는 cluster도 있다. VirtualService를 고치면 route를 비롯해 영향을 받는 설정을 다시 만들어야 하지만, 엔드포인트만 바뀌었다면 나머지는 그대로 두고 그 서비스의 엔드포인트 목록만 새로 만든다. 파드의 종료는 대부분 이렇게 가볍게 처리된다.

실제로 엔드포인트 목록만 나갔는지는 [istiod의 메트릭](https://istio.io/v1.31/docs/reference/commands/pilot-discovery/#metrics)으로 확인할 수 있다. `pilot_push_triggers`는 push가 일어난 원인별로, `pilot_xds_pushes`는 보낸 설정의 종류별로 횟수를 센다. 다른 변경이 없는 시간에 파드 하나를 지우고 아래 값을 조회했을 때, 원인에서는 `endpoint`만, 종류에서는 `eds`만 늘었다면 엔드포인트 목록만 보낸 것이다. 다른 종류도 함께 늘었다면 listener나 route 같은 설정까지 다시 보냈다는 뜻이다.

```text
sum by (type) (increase(pilot_push_triggers[5m]))
sum by (type) (increase(pilot_xds_pushes[5m]))
```

예외는 headless 서비스다. 일반적인 서비스는 가상 IP 하나로 요청을 받지만, headless 서비스에서는 클라이언트가 파드의 IP로 직접 연결한다. 그래서 HTTP가 아닌 포트를 여는 headless 서비스는 파드의 IP마다 listener가 필요하고, 파드 하나가 빠져도 listener까지 다시 만들어 보낸다. 게다가 종료 중인 파드의 listener는 상태가 바뀔 때가 아니라 주소가 EndpointSlice에서 완전히 빠질 때 없어진다. [Istio 문서](https://istio.io/v1.31/docs/ops/configuration/mesh/configuration-scoping/)도 이런 서비스는 파드 수에 비례해 설정이 커지기 때문에 규모가 크면 비용이 많이 든다고 설명한다.

### 새 목록을 받는 Envoy의 범위

무엇을 보낼지 정했으면 다음은 누구에게 보낼지다. Istio는 기본적으로 메시의 모든 Envoy가 모든 워크로드에 도달할 수 있게 설정하기 때문에, reviews 파드 하나가 종료되면 reviews를 호출한 적 없는 Envoy까지 새 목록을 받아야 한다. 덕분에 어떤 서비스든 별도의 설정 없이 호출할 수 있지만, 파드 하나의 변화도 메시 전체로 나간다.

[이 범위를 좁히는 방법](https://istio.io/v1.31/docs/ops/configuration/mesh/configuration-scoping/)은 세 가지이고, 각각 정하는 사람이 다르다. 요청을 보내는 쪽은 Istio의 [Sidecar 리소스](https://istio.io/v1.31/docs/reference/config/networking/sidecar/)에 있는 `egress.hosts`에 실제로 호출하는 서비스만 적어 나머지 서비스의 변화를 받지 않을 수 있다. 요청을 받는 쪽은 `exportTo`로 자기 서비스를 어느 네임스페이스에 보일지 정한다. 메시를 운영하는 쪽은 `discoverySelectors`로 istiod가 아예 무시할 네임스페이스를 정한다. 다만 범위에서 빠진 서비스를 호출하면 Envoy는 모르는 목적지로 다루므로, 범위를 좁히려면 실제 호출 관계부터 알아야 한다.

받을 Envoy가 정해져도 모두에게 동시에 보내지는 않는다. istiod가 Envoy에 새 설정을 보내는 일을 push라고 한다. 동시에 진행할 수 있는 push의 수에는 상한이 있어, 나머지 Envoy는 큐에서 차례를 기다린다. 이 상한은 따로 정하지 않으면 istiod가 실행되는 머신의 크기에 맞춰 자동으로 정해진다.[^3] 기다리는 동안 다른 변화가 또 생기면 그 Envoy를 큐에 하나 더 넣지 않고, 이미 기다리던 push에 새 변화를 합친다. 이미 push가 진행 중인 Envoy라면 새 변화를 모아 두었다가 그 push가 끝난 뒤 큐에 다시 넣는다. 그러니 큐에서 오래 기다린 Envoy도 중간 목록을 하나씩 받지 않고 마지막 목록을 한 번에 받는다.

Envoy마다 새 목록을 받는 시각은 여기서부터 달라진다. 같은 istiod에 연결된 Envoy라면 debounce로 늦어지는 시간은 같지만, 큐에서 기다리는 시간은 서로 다르다. istiod를 여러 개 띄웠다면 각자 따로 변화를 모으고 따로 큐를 운영하므로, 어느 istiod에 연결되어 있는지에 따라서도 시각이 달라진다.

## 엔드포인트 목록 전체를 보내는 이유

이제 차례가 된 Envoy에 어떤 메시지가 가는지 보자. istiod가 Envoy에 설정을 보낼 때 쓰는 프로토콜을 xDS라고 하고, 그중 엔드포인트를 전달하는 부분을 [EDS](https://www.envoyproxy.io/docs/envoy/latest/api-docs/xds_protocol)라고 한다. Envoy는 자기가 받은 cluster의 이름을 적어 엔드포인트 목록을 구독하고, istiod는 그 목록이 바뀔 때마다 새 목록을 보낸다. 앞에서 본 기본 설정에서는 메시의 모든 서비스가 cluster로 들어 있기 때문에, 호출한 적 없는 서비스의 목록까지 구독하게 된다.

reviews의 파드가 존 a에 둘, 존 b에 하나 있었고 존 a의 10.0.1.12가 종료되었다면, 다음과 같은 응답이 간다. `name`에 적힌 것이 cluster의 이름으로, 밖으로 나가는 요청 중 reviews 서비스의 9080 포트로 가는 것을 나타낸다. 읽기 쉽도록 일부 필드는 생략했다.

```yaml
type_url: type.googleapis.com/envoy.config.endpoint.v3.ClusterLoadAssignment
nonce: "n7"                       # 예시 값. 응답마다 다르다
resources:
- name: outbound|9080||reviews.default.svc.cluster.local
  resource:
    endpoints:
    - locality: {zone: zone-a}
      load_balancing_weight: 1    # 엔드포인트가 둘일 때는 2
      lb_endpoints:
      - endpoint: {address: {socket_address: {address: 10.0.1.47, port_value: 9080}}}
    - locality: {zone: zone-b}
      load_balancing_weight: 1
      lb_endpoints:
      - endpoint: {address: {socket_address: {address: 10.0.2.8, port_value: 9080}}}
```

istiod가 보내는 것은 10.0.1.12를 빼라는 명령이 아니라 남은 엔드포인트 전체의 목록이다. 어느 엔드포인트가 빠졌는지는 Envoy가 가지고 있던 목록과 비교해 알아낸다. EDS는 서비스 하나의 엔드포인트 목록을 통째로 주고받을 뿐, 그 안의 엔드포인트 하나만 고치는 방법은 제공하지 않는다. Envoy에는 엔드포인트를 더 작은 단위로 나누어 받는 [LEDS](https://www.envoyproxy.io/docs/envoy/latest/api-v3/config/endpoint/v3/endpoint_components.proto#config-endpoint-v3-ledsclusterlocalityconfig)도 있지만, istiod가 만드는 목록은 LEDS를 쓰지 않는다. 따라서 파드가 500개인 서비스에서 하나가 빠지면 499개가 담긴 목록이 다시 간다.

목록에는 주소 말고도 함께 바뀌는 값이 있다. 엔드포인트는 앞에서 istiod가 기록해 둔 존에 따라 묶이고, 묶음마다 가중치가 붙는다. 이 가중치는 기본적으로 묶음에 속한 엔드포인트의 가중치를 더한 값이다. 엔드포인트의 가중치는 따로 정하지 않으면 1이므로, 존 a의 파드 하나가 빠지면 묶음의 가중치도 2에서 1로 줄어든다. Envoy가 이 값을 요청 분배에 쓰는 것은 locality 가중 로드밸런싱을 설정했을 때뿐이지만, 목록에는 언제나 들어 있다. 그래서 주소 하나만 지워서는 새 목록과 같아지지 않는다.

바뀐 부분만 보내면 되지 않을까? 실제로 Istio는 1.22부터 바뀐 부분만 보내는 [Delta xDS](https://istio.io/latest/news/releases/1.22.x/announcing-1.22/upgrade-notes/#delta-xds-on-by-default)를 기본으로 쓰고, 위의 응답도 Delta xDS의 응답이다. 하지만 Delta xDS가 말하는 바뀐 부분은 서비스 단위다. reviews의 파드가 바뀌었을 때 ratings의 목록을 보내지 않을 뿐, reviews의 목록 안에서 무엇이 바뀌었는지는 알려 주지 않는다. 엔드포인트는 이전 방식에서도 바뀐 서비스의 목록만 보내면 됐기 때문에, 파드 하나가 종료될 때 Delta xDS로 줄어드는 양은 거의 없다. 차이가 크게 나는 것은 이전 방식에서 하나만 바뀌어도 전체를 다시 보내야 했던 cluster다. listener도 이전 방식에서 전체를 보내야 하는 타입이지만, istiod는 Delta xDS를 써도 listener를 전체로 만들어 보낸다.

메시가 커지면 목록을 보내는 비용도 늘어난다. 앞의 서비스를 Envoy 1,000개가 받고 있다면 499개짜리 목록이 1,000번 나간다. 한 번에 보내는 엔드포인트 정보만 약 50만 건이고, 앞에서 말한 두 번의 변화가 따로 처리되면 이 양이 두 번 나간다. 보낼 것이 많아지면 큐에서 기다리는 시간이 길어지고, 처음 받은 Envoy와 마지막에 받은 Envoy의 시차도 벌어진다. 이 서비스를 실제로 호출하는 Envoy가 50개뿐이라면, 앞에서 본 방법으로 범위를 좁혀 한 번에 보내는 양을 약 2만 5천 건으로 줄일 수 있다.

그럼에도 목록 전체를 보내는 방식은 늦게 받는 Envoy가 있을 때 유리하다. 하나를 빼라는 명령은 받는 쪽이 직전 목록을 정확히 알고 있어야 맞게 동작하기 때문에, 중간에 명령 하나를 놓치면 그 뒤의 목록이 계속 어긋난다. 반면 전체 목록을 받으면 debounce나 큐에서 중간 변화가 합쳐졌든, 연결이 끊겼다가 다시 맺어졌든, 마지막 목록 하나만으로 모두 같은 상태가 된다. istiod가 중간 변화를 건너뛰고 마지막 결과만 보내도 되는 것은 이 때문이다.

## ACK와 실제 적용의 차이

istiod가 보낸 응답은 Envoy에 바로 닿지 않는다. sidecar 컨테이너인 istio-proxy 안에는 Envoy와 함께 pilot-agent라는 프로세스가 떠 있고, istiod와 연결을 맺는 것은 pilot-agent다. Envoy는 같은 컨테이너 안의 소켓으로 pilot-agent에 연결하고, pilot-agent는 둘 사이에서 요청과 응답을 전달한다. 워크로드의 [인증서를 istiod에서 받아 갱신](https://istio.io/v1.31/docs/concepts/security/#pki)하고 Envoy에 넘기는 것도 pilot-agent이므로, istiod와 주고받는 일은 모두 pilot-agent를 거친다고 보면 된다. pilot-agent는 설정을 고쳐서 넘기기도 하는데, 원격에 있는 Wasm 모듈을 쓰는 설정이 오면 모듈을 대신 내려받고 로컬 파일을 가리키도록 바꾼다. 이 기능은 기본으로 켜져 있다. 엔드포인트 목록은 고칠 것이 없어 그대로 Envoy에 전달된다.

목록을 받은 Envoy는 같은 길로 istiod에 답을 보낸다. 받은 응답의 nonce를 적어 보내면 [ACK](https://www.envoyproxy.io/docs/envoy/latest/api-docs/xds_protocol)이고, 여기에 오류 내용을 담은 `error_detail`이 함께 있으면 NACK이다. nonce는 응답마다 붙는 고유한 값이라, 여러 응답이 오가는 중에도 어느 응답에 대한 답인지 구분할 수 있다.

```yaml
type_url: type.googleapis.com/envoy.config.endpoint.v3.ClusterLoadAssignment
response_nonce: "n7"              # 위의 응답에 대한 ACK
# error_detail이 있으면 NACK
```

그렇다면 istiod는 모든 Envoy가 새 목록을 쓰기 시작한 순간을 알 수 있을까? istiod가 확인할 수 있는 것은 이 ACK까지다. `istioctl proxy-status -v 1`을 실행하면 이를 바탕으로 한 Envoy별 [동기화 상태](https://istio.io/v1.31/docs/ops/diagnostic-tools/proxy-cmd/)를 볼 수 있다. istiod가 보낸 설정에 아직 ACK가 오지 않았으면 STALE, 마지막 설정까지 ACK가 왔으면 SYNCED다. `-v 1`을 빼면 구독 중인 타입만 나온다.

받은 설정 중에 올바르지 않은 것이 있으면 Envoy는 ACK 대신 NACK을 보낸다. 이 경우에는 적용되지 않은 설정이 있다는 사실이 istiod에 전해져 동기화 상태가 ERROR로 바뀌고, 거부된 응답의 수를 `pilot_total_xds_rejects` 메트릭으로 셀 수도 있다. 문제는 거부하지 않은 경우다. ACK는 받은 설정이 올바르고 적용할 생각이라는 뜻일 뿐 적용을 마쳤다는 뜻이 아니며, [Envoy 문서](https://www.envoyproxy.io/docs/envoy/latest/api-docs/xds_protocol)는 ACK를 보낸 뒤에도 적용에 실패할 수 있다고 적고 있다. 그러니 모든 Envoy가 SYNCED여도 모든 요청이 새 목록을 따른다고 말할 수는 없다.

### worker thread마다 따로 가진 목록

ACK를 보낸 시점과 새 목록을 쓰기 시작하는 시점이 다른 이유는 Envoy의 구조를 보면 짐작할 수 있다. Envoy에서 설정을 받는 것은 main thread지만, 요청을 보낼 엔드포인트를 고르는 것은 여러 worker thread다. main thread가 목록을 바꾸는 동안에도 worker들은 계속 요청을 처리하고 있으므로, 둘 사이에서 목록을 안전하게 주고받을 방법이 필요하다.

목록을 주고받는 가장 단순한 방법은 목록 하나를 함께 쓰고 lock으로 보호하는 것이다. 그러면 모든 worker가 언제나 같은 목록을 보지만, 요청을 처리할 때마다 lock을 거쳐야 한다. Envoy는 대신 worker마다 자기 사본을 갖게 했다. worker는 요청을 처리하는 동안 누구도 기다리지 않고 자기 사본을 읽으면 된다. 설정이 바뀌면 main thread가 각 worker에 갱신 작업을 보내고, worker는 자기 [event loop](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/intro/threading_model)에서 차례가 왔을 때 그 작업을 실행한다.

istiod에서 worker까지 목록이 전달되는 경로를 그리면 다음과 같다. 화살표가 갈라지는 곳마다 받는 시각이 달라질 수 있다.

```mermaid
flowchart LR
  I["istiod<br/>debounce, push 큐"] --> A["Envoy A<br/>main thread"]
  I --> B["Envoy B<br/>main thread"]
  A --> A1["worker 1의 사본"]
  A --> A2["worker 2의 사본"]
  B --> B1["worker 1의 사본"]
  B --> B2["worker 2의 사본"]
```

worker들이 가진 사본이 모두 같은 순간에 바뀐다는 보장은 없다. 문서가 엔드포인트 목록을 예로 들어 설명하지는 않지만, 이 구조라면 같은 Envoy 안에서도 worker마다 새 목록을 쓰기 시작하는 시점이 다를 수 있다. 동시에 들어온 두 요청이 서로 다른 목록을 보고 처리될 수도 있는 것이다. 그 차이는 debounce나 큐보다 훨씬 짧겠지만, 직접 재 보지는 않았다.

### 이미 열려 있던 연결의 처리

worker의 사본에서 10.0.1.12가 빠지면 그 worker는 새 요청을 이 파드로 보내지 않는다. 하지만 이 파드와 맺어 둔 연결은 아직 남아 있다. Envoy는 요청마다 연결을 새로 맺지 않고, worker마다 엔드포인트별로 연결을 모아 두었다가 다시 쓰기 때문이다. 이렇게 모아 둔 연결을 [connection pool](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/connection_pooling)이라고 한다.

엔드포인트가 목록에서 빠지면 각 worker는 그 엔드포인트의 connection pool도 정리한다. 새 요청은 더 받지 않고, 처리 중이던 요청은 끝까지 마친 다음 연결을 닫는다. active health check를 설정한 cluster만 예외로, health check를 통과하는 동안에는 목록에서 빠진 엔드포인트도 지우지 않는다. 따라서 새 목록을 받았다고 해서 Envoy가 처리 중이던 요청을 끊지는 않는다. 다만 이것은 요청을 보낸 쪽의 이야기라, 응답을 다 보내기 전에 파드가 먼저 종료되면 그 요청은 실패한다.

## 모든 Envoy가 동시에 바뀌지 않는 이유

지금까지 따라온 경로에는 단계마다 시차가 있었다. istiod는 변화를 모으느라 적어도 100ms를 기다리고, Envoy들은 큐에서 서로 다른 시간을 기다린다. 목록을 받은 뒤에도 worker마다 새 목록을 쓰기 시작하는 시점이 다를 수 있다. 메시의 모든 Envoy가 한꺼번에 바뀌는 단계는 어디에도 없다.

이것은 고쳐야 할 결함이 아니라 설계에서 정한 것이다. [Envoy 문서](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/service_discovery#arch-overview-service-discovery-eventually-consistent)는 서비스 디스커버리에 완전한 일관성이 필요하지 않다는 생각으로 설계했다고 밝히며, active health check를 함께 쓰는 구성을 권장한다. 모두의 확인을 받아야만 목록을 바꿀 수 있는 구조라면, Envoy 하나만 응답하지 않아도 나머지 Envoy까지 목록을 바꾸지 못할 것이다.

이 선택의 효과는 istiod가 멈췄을 때 가장 잘 드러난다. istiod와 연결이 끊겨도 Envoy는 [마지막으로 받은 설정으로 요청을 계속 처리](https://www.envoyproxy.io/docs/envoy/latest/api-docs/xds_protocol)하기 때문에, istiod가 멈췄다고 해서 메시의 요청이 곧바로 실패하지는 않는다. 물론 그동안 종료된 파드의 주소도 목록에 그대로 남는다. 목록에 [만료 시간](https://www.envoyproxy.io/docs/envoy/latest/api-v3/config/endpoint/v3/endpoint.proto)을 정할 수도 있지만, Envoy의 기본값은 만료되지 않는 것이고 Istio도 이 값을 설정하지 않는다. 연결이 끊긴 동안에는 새 목록이 전달되지 않으므로, 이제부터 말하는 대기는 istiod가 정상일 때만 효과가 있다.

## 파드가 종료 전에 기다려야 하는 이유

종료 중인 파드에는 한동안 새 요청이 들어온다. 아직 목록을 바꾸지 못한 Envoy가 있기 때문이다. 이때 애플리케이션이 종료 신호를 받자마자 연결을 거부하면 이 요청들은 실패할 수 있다. Istio는 HTTP 요청을 기본으로 두 번 재시도하지만, 연결을 맺지 못한 경우처럼 정해진 실패에만 재시도한다.[^4] 파드가 요청을 처리하다가 종료되어 응답이 끊긴 경우는 여기에 들어 있지 않다. 따라서 파드는 Envoy들이 목록을 바꾸는 동안 요청을 계속 처리하며 기다렸다가 종료해야 한다.

컨테이너의 [`preStop`](https://kubernetes.io/docs/concepts/containers/container-lifecycle-hooks/)에 몇 초의 대기를 넣으라는 조언은 여기서 나온다. 파드에 삭제 요청이 들어오면 EndpointSlice의 갱신과 [파드의 종료 절차](https://kubernetes.io/docs/concepts/workloads/pods/pod-termination/#pod-termination-flow)가 동시에 시작된다. 쿠버네티스는 `preStop`이 끝난 뒤에 애플리케이션에 종료 신호를 보내므로, 여기에 대기를 넣으면 새 목록이 Envoy들에 전달되는 동안 애플리케이션은 평소처럼 요청을 받는다. 아직 목록을 바꾸지 못한 Envoy가 보낸 요청도 이 시간에는 처리된다.

```yaml
spec:
  terminationGracePeriodSeconds: 45   # preStop 대기까지 포함한 시간
  containers:
  - name: app
    lifecycle:
      preStop:
        sleep:
          seconds: 15                 # 예시 값. 아래의 측정으로 정한다
```

대기 시간을 늘릴 때는 `terminationGracePeriodSeconds`도 함께 봐야 한다. 기본값이 30초인 이 유예 시간은 `preStop`이 시작되기 전부터 줄어들기 때문에, 대기에 다 써 버리면 애플리케이션은 처리 중이던 요청을 마무리하지 못한 채 강제로 종료된다. 앞에서 본 것처럼 Envoy는 이미 보낸 요청의 응답을 끝까지 기다리므로, 유예 시간에는 대기할 시간과 마무리할 시간이 모두 들어가야 한다.

기다리는 동안에는 종료되는 파드의 istio-proxy도 함께 떠 있어야 한다. 들어오는 요청이 istio-proxy를 거쳐 애플리케이션에 전달되기 때문이다. 이 조건이 지켜지는지는 istio-proxy가 어떤 방식으로 떠 있는지에 달려 있다. `kubectl get pod <pod> -o jsonpath="{.spec.initContainers[*].name}"`의 출력에 istio-proxy가 있으면 쿠버네티스의 [native sidecar](https://kubernetes.io/docs/concepts/workloads/pods/sidecar-containers/#sidecar-containers-and-pod-lifecycle)이고, 없으면 일반 컨테이너다. Istio 1.31은 노드의 kubelet 버전을 보고 둘 중 하나를 자동으로 고르며, 클러스터의 노드가 모두 1.33 이상이어야 native sidecar로 띄운다.[^5]

native sidecar는 애플리케이션 컨테이너를 돕는 컨테이너를 위해 쿠버네티스가 따로 제공하는 방식이다. kubelet은 애플리케이션 컨테이너가 완전히 멈춘 뒤에야 native sidecar에 종료 신호를 보내므로, 이 경우에는 따로 할 일이 없다. 반면 일반 컨테이너라면 두 컨테이너의 종료가 함께 시작되고, istio-proxy는 기본 5초 동안 기존 연결을 정리한 뒤 먼저 종료될 수 있다. 이때는 정리 시간을 정하는 [`terminationDrainDuration`](https://istio.io/v1.31/docs/reference/config/istio.mesh.v1alpha1/#ProxyConfig-termination_drain_duration)도 애플리케이션이 대기하고 마무리하는 시간보다 길게 잡아야 한다. 이 시간도 `terminationGracePeriodSeconds` 안에 들어가야 한다.

정리 시간을 고정하는 대신, 연결이 모두 없어질 때까지 istio-proxy를 띄워 둘 수도 있다. istio-proxy에 환경 변수 [`EXIT_ON_ZERO_ACTIVE_CONNECTIONS`](https://istio.io/v1.31/docs/reference/commands/pilot-agent/#envvars)를 true로 설정하면, `MINIMUM_DRAIN_DURATION`만큼 기다린 뒤부터 활성 연결의 수를 확인하고 0이 되면 종료한다. 기다리는 시간에는 따로 상한이 없어, 연결이 남아 있으면 유예 시간이 끝날 때 강제로 종료된다. 다만 애플리케이션이 대기하는 중에도 연결이 잠시 모두 없어질 수 있다. 이때 istio-proxy가 먼저 종료되지 않게 하려면, 기본값이 5초인 `MINIMUM_DRAIN_DURATION`을 애플리케이션의 대기 시간보다 길게 잡아야 한다.

### 대기 시간을 정하는 방법

대기 시간을 정하려면 새 목록이 모든 Envoy에 전달되는 데 걸리는 시간을 알아야 한다. 이 중 istiod 안에서 걸리는 시간은 [두 메트릭](https://istio.io/v1.31/docs/reference/commands/pilot-discovery/#metrics)으로 볼 수 있다. `pilot_debounce_time`은 첫 변화가 들어온 때부터 debounce를 마치고 push 큐에 넣을 때까지의 시간이다. `pilot_proxy_convergence_time`은 그 뒤 큐에서 기다렸다가 Envoy에 전송을 마칠 때까지의 시간이다. Istio 문서는 이 메트릭을 설정이 바뀐 때부터 잰다고 설명하지만, 1.31의 코드는 큐에 넣는 때부터 잰다. 두 메트릭은 히스토그램이고 구간이 1초, 3초, 5초, 10초처럼 넓으므로, 조회한 p99는 어림값으로 봐야 한다.

```text
histogram_quantile(0.99, sum by (le) (rate(pilot_debounce_time_bucket[5m])))
histogram_quantile(0.99, sum by (le) (rate(pilot_proxy_convergence_time_bucket[5m])))
```

종료 중인 파드로 끝까지 요청을 보내는 것은 가장 늦게 목록을 받은 Envoy이므로, 평균이 아니라 위와 같이 p99처럼 늦은 쪽을 봐야 한다. 배포가 몰리는 시간대의 두 값을 더해서 시작하면 된다. 예를 들어 각각 2초와 3초였다면 5초가 출발점이다. 여기에는 삭제 요청이 EndpointSlice를 거쳐 istiod에 전해지는 시간과, 전송된 목록을 Envoy가 적용하는 시간이 들어 있지 않다. p99보다 늦은 Envoy도 있으므로 실제 대기 시간은 이보다 길어야 한다.

메트릭에 들어 있지 않은 시간까지 포함한 지연은 직접 재 볼 수 있다. 아래 명령은 EndpointSlice의 상태와 클라이언트 Envoy 두 개가 가진 목록을 시각과 함께 반복해서 보여 준다. 명령을 띄워 놓고 다른 터미널에서 reviews 파드를 지운다.

```bash
CLUSTER="outbound|9080||reviews.default.svc.cluster.local"
while true; do
  date +%T
  kubectl get endpointslice -l kubernetes.io/service-name=reviews \
    -o jsonpath='{range .items[*].endpoints[*]}{.addresses[0]} terminating={.conditions.terminating}{"\n"}{end}'
  istioctl proxy-config endpoints <client-pod-1> --cluster "$CLUSTER" | sed 's/^/[client-1] /' &
  istioctl proxy-config endpoints <client-pod-2> --cluster "$CLUSTER" | sed 's/^/[client-2] /' &
  wait
  sleep 1
done
```

EndpointSlice에서 그 파드의 `terminating`이 true로 바뀐 때부터 Envoy의 목록에서 주소가 빠질 때까지가 그 Envoy의 지연이다. 한 번의 삭제를 두 Envoy에서 함께 보기 때문에 반영되는 시각이 서로 다른지도 비교할 수 있다. 다만 명령을 반복하는 간격보다 짧은 차이나 worker마다의 차이는 이 방법으로 보이지 않는다. 대기 시간은 이렇게 잰 지연과 메트릭에서 얻은 값 중 긴 쪽을 기준으로 여유를 더해 정한다.

파드의 종료가 메시의 모든 Envoy에 반영되는 순간은 언제일까? 마지막 worker가 사본을 바꾸는 순간이지만, 지금까지 살펴본 구성 요소 중에는 그 순간을 알 수 있는 것이 없다. istiod는 ACK까지만 확인하고, Envoy는 다른 Envoy의 상태를 모르고, 종료되는 파드는 어느 Envoy가 아직 자기 주소를 갖고 있는지 모른다. 모든 Envoy에 반영됐다는 신호를 기다릴 수 없으므로, 파드는 반영되고도 남을 만큼의 시간을 정해 두고 기다려야 한다.

## References

- Kubernetes, “[EndpointSlices: Conditions](https://kubernetes.io/docs/concepts/services-networking/endpoint-slices/#conditions)”.
- Kubernetes, “[Termination of Pods](https://kubernetes.io/docs/concepts/workloads/pods/pod-termination/#pod-termination-flow)”.
- Kubernetes, “[Sidecar Containers](https://kubernetes.io/docs/concepts/workloads/pods/sidecar-containers/#sidecar-containers-and-pod-lifecycle)”.
- Istio, “[Configuration Scoping](https://istio.io/v1.31/docs/ops/configuration/mesh/configuration-scoping/)”.
- Istio, “[Debugging Envoy and Istiod](https://istio.io/v1.31/docs/ops/diagnostic-tools/proxy-cmd/)”.
- Envoy, “[xDS REST and gRPC protocol](https://www.envoyproxy.io/docs/envoy/latest/api-docs/xds_protocol)”.
- Envoy, “[Threading model](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/intro/threading_model)”.
- Envoy, “[Connection pooling](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/connection_pooling)”.
- Envoy, “[On eventually consistent service discovery](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/service_discovery#arch-overview-service-discovery-eventually-consistent)”.

[^1]: Istio, “[1.31 Change Notes](https://istio.io/latest/news/releases/1.31.x/announcing-1.31/change-notes/)”.
[^2]: Istio, “[1.25 Change Notes](https://istio.io/latest/news/releases/1.25.x/announcing-1.25/change-notes/)”.
[^3]: Istio, “[pilot-discovery: Environment variables](https://istio.io/v1.31/docs/reference/commands/pilot-discovery/#envvars)”.
[^4]: Istio, “[VirtualService: HTTPRetry](https://istio.io/v1.31/docs/reference/config/networking/virtual-service/#HTTPRetry)”.
[^5]: Istio, “[1.27 Change Notes](https://istio.io/latest/news/releases/1.27.x/announcing-1.27/change-notes/)”.

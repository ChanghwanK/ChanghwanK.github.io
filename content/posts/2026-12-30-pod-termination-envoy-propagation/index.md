---
title: "파드 하나의 종료가 메시 전체 Envoy에 반영되기까지"
description: "파드의 종료가 모든 Envoy에 동시에 반영되지 않는 이유와, 그래서 파드가 기다려야 하는 이유"
date: 2026-12-30
status: writing
thumbnail: ./thumbnail.png
tags:
  - Istio
  - Envoy
  - xDS
  - Service Mesh
---

`kubectl delete pod`를 실행하면 터미널은 파드가 삭제되었다고 답한다. 명령을 실행한 사람이 보기에는 그 순간 파드가 삭제되어 사라지고, 조금 뒤 목록을 다시 조회해 보면 그 파드는 정말로 보이지 않는다.

하지만 서비스 메시 안에서는 그렇지 않다. Istio의 sidecar 모드에서 요청을 어느 파드로 보낼지는 클라이언트 파드마다 sidecar로 붙어 있는 Envoy가 정한다. Envoy는 컨트롤 플레인인 istiod가 보내 준 엔드포인트 목록을 보고 고르기 때문에, 새 목록을 받기 전까지는 종료 중인 파드에도 요청을 보낸다. 그래서 같은 시각에도 목록을 이미 바꾼 Envoy와 아직 바꾸지 못한 Envoy가 함께 있게 된다.

그렇다면 파드의 종료가 메시의 모든 Envoy에 반영되는 순간은 언제일까? 이 글은 Istio 1.31의 sidecar 모드와 단일 클러스터를 기준으로, 파드 하나가 종료될 때 그 변화가 전달되는 경로를 따라가며 이 질문에 답한다. 단계마다 쓰이는 필드와 설정은 [이전 글](/2026-10-04-istio-xds-endpoint-propagation/)에 정리해 두었다.

## 파드 삭제와 엔드포인트의 상태

삭제 요청이 들어와도 파드의 주소는 바로 지워지지 않는다. istiod는 EndpointSlice를 보고 서비스에 속한 파드의 주소를 파악하는데, 이 주소는 파드가 종료를 마친 뒤에야 EndpointSlice에서 빠진다. 삭제 요청 직후에는 주소가 그대로 남은 채 상태만 다음과 같이 바뀐다.

```yaml
endpoints:
- addresses: ["10.0.1.12"]
  conditions:
    ready: false        # true에서 바뀜
    serving: true       # 아직 요청을 처리할 수 있음
    terminating: true   # false에서 바뀜
```

종료 중인 파드라고 해서 곧바로 요청을 처리하지 못하는 것은 아니다. 그래서 쿠버네티스는 종료 중인지를 `terminating`으로, 요청을 처리할 수 있는지를 `serving`으로 나누어 표시한다[^1]. 위의 예시는 새 요청을 보내지 않는 편이 좋지만, 들어온 요청은 아직 처리할 수 있는 상태다. 뒤에서 볼 `preStop`의 대기가 바로 이 상태에서 이루어진다.

결국 명령은 한 번 실행했지만 istiod가 받는 변화는 엔드포인트가 종료 중으로 바뀌는 것과 주소가 목록에서 빠지는 것, 두 번이다. 이 중 새 요청을 멈추는 데 필요한 것은 첫 번째 변화다. istiod는 종료 중인 엔드포인트를 뺀 새 목록을 만들어 Envoy에 보내고[^2], Envoy는 이 목록을 받아야 새 요청을 멈춘다. 그러니 이제 살펴볼 것은 새 목록이 언제 도착하는가이다.

## 변화를 모아서 보내는 istiod

istiod는 엔드포인트가 바뀌어도 새 목록을 바로 보내지 않는다. replica가 20개인 Deployment를 롤링 업데이트하면 파드가 교체될 때마다 EndpointSlice 이벤트가 들어온다. 그때마다 목록을 다시 만들어 보내면 대부분은 곧바로 다음 목록에 덮어쓰인다. 그래서 istiod는 이벤트를 잠시 모았다가 한 번에 보내며, 이 동작을 debounce라고 한다.

기다리는 시간은 이벤트가 얼마나 이어지는지에 따라 달라진다. istiod는 새로운 이벤트가 100ms 동안 없으면 모은 변화를 보낸다. 예를 들어 이벤트가 0ms, 60ms, 120ms에 하나씩 들어왔다면, 마지막 이벤트에서 100ms가 지난 220ms에 세 변화를 한 번에 보낸다. 하지만 이 조건만 있으면 이벤트가 끊이지 않는 동안 아무것도 보내지 못하기 때문에, 기다린 시간이 10초가 되면 그때까지 모인 변화를 보낸다[^3]. 파드 하나를 지웠을 때는 100ms면 끝날 기다림이 배포가 몰리는 시간대에는 10초까지 길어질 수 있는 것이다.

debounce가 끝나도 모든 Envoy가 동시에 목록을 받지는 않는다. Istio는 기본적으로 메시의 모든 Envoy가 모든 워크로드에 도달할 수 있게 설정하기 때문에[^4], `reviews` 파드 하나가 종료되면 `reviews`를 호출한 적 없는 Envoy까지 새 목록을 받아야 한다. istiod가 Envoy에 새 설정을 보내는 일을 push라고 한다. 동시에 진행할 수 있는 push의 수에는 상한이 있기 때문에[^5], 나머지 Envoy는 큐에서 차례를 기다린다. 같은 istiod에 연결된 Envoy라면 debounce로 늦어지는 시간은 같지만, 큐에서 기다리는 시간은 서로 다르다. Envoy마다 새 목록을 받는 시각은 여기서부터 달라진다.

## 엔드포인트 목록 전체를 보내는 이유

차례가 된 Envoy에 istiod가 보내는 것은 이 파드를 빼라는 명령이 아니라 남은 엔드포인트 전체의 목록이다. istiod가 Envoy에 설정을 보낼 때 쓰는 프로토콜을 xDS라고 하고, 그중 엔드포인트를 전달하는 부분을 EDS라고 한다. EDS는 서비스 하나의 엔드포인트 목록을 통째로 주고받을 뿐, 그 안의 엔드포인트 하나만 고치는 방법은 제공하지 않는다[^6]. 따라서 파드가 500개인 서비스에서 하나가 빠지면 499개가 담긴 목록이 다시 간다.

바뀐 부분만 보내면 되지 않을까? 실제로 Istio는 1.22부터 바뀐 부분만 보내는 Delta xDS를 기본으로 쓴다[^7]. 하지만 Delta xDS에서도 가장 작은 단위는 서비스 하나의 목록이라, 엔드포인트 하나가 빠질 때는 달라지는 것이 거의 없다. istiod가 엔드포인트만 바뀐 경우를 훨씬 가벼운 push로 처리하기는 한다[^8]. 하지만 이때 줄어드는 것은 라우팅 규칙 같은 다른 설정이고, 엔드포인트 목록은 그대로 전체를 보낸다.

메시가 커지면 목록을 보내는 비용도 늘어난다. 앞의 서비스를 Envoy 1,000개가 받고 있다면 499개짜리 목록이 1,000번 나간다. 파드 하나가 빠질 때마다 엔드포인트 정보를 약 50만 건 보내는 것이다. 보낼 것이 많아지면 큐에서 기다리는 시간이 길어지고, 처음 받은 Envoy와 마지막에 받은 Envoy의 시차도 벌어진다. Sidecar 리소스의 `egress.hosts`에 실제로 호출하는 서비스만 적으면 목록을 받을 Envoy를 줄일 수 있지만, 꼭 받아야 하는 Envoy들 사이의 시차까지 없어지지는 않는다.

그럼에도 목록 전체를 보내는 방식은 늦게 받는 Envoy가 있을 때 유리하다. 하나를 빼라는 명령은 받는 쪽이 직전 목록을 정확히 알고 있어야 맞게 동작한다. 중간에 명령 하나를 놓치면 그 뒤의 목록이 계속 어긋난다. 반면 전체 목록을 받으면 debounce로 중간 변화가 합쳐졌든, 연결이 끊겼다가 다시 맺어졌든, 마지막 목록 하나만으로 모두 같은 상태가 된다. istiod가 중간 변화를 건너뛰고 마지막 결과만 보내도 되는 것은 이 때문이다.

## ACK와 실제 적용의 차이

그렇다면 istiod는 모든 Envoy가 새 목록을 쓰기 시작한 순간을 알 수 있을까? istiod가 확인할 수 있는 것은 Envoy가 목록을 받고 보내는 ACK다. `istioctl proxy-status -v 1`을 실행하면 이를 바탕으로 한 Envoy별 동기화 상태를 볼 수 있다. istiod가 보낸 설정에 아직 ACK가 오지 않았으면 `STALE`, 마지막 설정까지 ACK가 왔으면 `SYNCED`다[^9].

받은 설정 중에 올바르지 않은 것이 있으면 Envoy는 ACK 대신 NACK을 보낸다. 이 경우에는 적용되지 않은 설정이 있다는 사실이 istiod에 전해지고, 거부된 응답의 수를 `pilot_total_xds_rejects` 메트릭으로 셀 수도 있다[^10]. 문제는 거부하지 않은 경우다.

모든 Envoy가 `SYNCED`여도 모든 요청이 새 목록을 따른다고 말할 수는 없다. ACK는 받은 설정이 올바르고 적용할 생각이라는 뜻일 뿐 적용을 마쳤다는 뜻이 아니며, Envoy 문서는 ACK를 보낸 뒤에도 적용에 실패할 수 있다고 적고 있다[^6].

ACK를 보낸 시점과 새 목록을 쓰기 시작하는 시점이 다른 이유는 Envoy의 구조를 보면 짐작할 수 있다. Envoy에서 설정을 받는 것은 main thread지만, 요청을 보낼 엔드포인트를 고르는 것은 여러 worker thread다. main thread가 목록을 바꾸는 동안에도 worker들은 계속 요청을 처리하고 있으므로, 둘 사이에서 목록을 안전하게 주고받을 방법이 필요하다.

목록을 주고받는 가장 단순한 방법은 목록 하나를 함께 쓰고 lock으로 보호하는 것이다. 그러면 모든 worker가 언제나 같은 목록을 보지만, 요청을 처리할 때마다 lock을 거쳐야 한다. Envoy는 대신 worker마다 자기 사본을 갖게 했다. worker는 요청을 처리하는 동안 누구도 기다리지 않고 자기 사본을 읽으면 된다. 설정이 바뀌면 main thread가 각 worker에 갱신 작업을 보내고, worker는 자기 event loop에서 차례가 왔을 때 그 작업을 실행한다[^11]. 

istiod에서 worker까지 목록이 전달되는 경로를 그리면 다음과 같다. 화살표가 갈라지는 곳마다 받는 시각이 달라진다.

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

## 파드가 종료 전에 기다려야 하는 이유

Envoy는 모두가 같은 순간에 같은 목록을 보는 것을 처음부터 목표로 삼지 않았다. Envoy 문서는 서비스 디스커버리에 완전한 일관성이 필요하지 않다는 생각으로 설계했다고 밝힌다[^12]. 모두의 확인을 받아야만 목록을 바꿀 수 있는 구조라면, Envoy 하나만 응답하지 않아도 나머지 Envoy까지 목록을 바꾸지 못할 것이다.

이 선택의 효과는 istiod가 멈췄을 때 가장 잘 드러난다. istiod와 연결이 끊겨도 Envoy는 마지막으로 받은 설정으로 요청을 계속 처리하기 때문에[^6], istiod가 멈췄다고 해서 메시의 요청이 곧바로 실패하지는 않는다. 물론 그동안 종료된 파드의 주소도 목록에 그대로 남고, Envoy의 기본값으로는 이 목록이 만료되지도 않는다[^13]. 연결이 끊긴 동안에는 파드가 얼마를 기다려도 새 목록이 전달되지 않으므로, 이제부터 말하는 대기는 istiod가 정상일 때의 이야기다.

istiod가 정상이어도 종료 중인 파드에는 한동안 새 요청이 들어온다. 아직 목록을 바꾸지 못한 Envoy가 있기 때문이다. 이때 애플리케이션이 종료 신호를 받자마자 연결을 거부하면 istiod와 Envoy가 모두 정상이어도 이 요청들은 실패할 수 있다. Istio가 HTTP 요청을 기본으로 두 번 재시도하기 때문에 일부는 결국 성공하겠지만[^14], 재시도한다고 모든 요청이 성공하는 것은 아니다. 따라서 파드는 Envoy들이 목록을 바꾸는 동안 요청을 계속 처리하며 기다렸다가 종료해야 한다.

흔히 컨테이너의 `preStop`에 몇 초의 대기를 넣으라고 한다. 이유를 모르고 보면 근거 없는 관습 같지만, 새 목록이 모든 Envoy에 전달되는 데 시간이 걸린다는 것을 알고 나면 대기의 의미가 분명해진다. 쿠버네티스는 `preStop`이 끝난 뒤에 종료 신호를 보내기 때문에, 그동안 애플리케이션은 평소처럼 요청을 받는다. 아직 목록을 바꾸지 못한 Envoy가 보낸 요청도 이 시간에는 처리된다.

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

대기 시간을 늘릴 때는 `terminationGracePeriodSeconds`도 함께 봐야 한다. 기본값이 30초인 이 유예 시간은 `preStop`이 시작되기 전부터 줄어든다[^15]. `preStop`이 유예 시간을 다 써 버리면 애플리케이션은 처리 중이던 요청을 마무리하지 못한 채 강제로 종료된다. 새 목록은 새 요청을 보낼 곳을 바꿀 뿐이고, 이미 열린 연결에서 처리 중이던 요청은 파드가 끝까지 처리해야 한다[^16]. 따라서 유예 시간에는 대기할 시간과 마무리할 시간이 모두 들어가야 한다.

이 대기는 애플리케이션 컨테이너에 넣어야 한다. Envoy는 istio-proxy라는 sidecar 컨테이너 안에서 실행되고, Istio 1.27부터 istio-proxy는 조건이 맞으면 쿠버네티스의 native sidecar로 뜬다[^17]. native sidecar는 애플리케이션 컨테이너보다 늦게 종료되는 컨테이너로, kubelet은 애플리케이션 컨테이너가 완전히 멈춘 뒤에야 종료 신호를 보낸다[^18]. 애플리케이션이 기다리는 동안에는 istio-proxy도 함께 떠 있지만, 애플리케이션이 먼저 멈추면 istio-proxy가 남아 있어도 요청을 처리할 곳이 없다.

istio-proxy가 일반 컨테이너로 떠 있다면 애플리케이션만 기다려서는 부족하다. 이때는 두 컨테이너의 종료가 함께 시작되고, istio-proxy는 기본 5초 동안 기존 연결을 정리한 뒤 종료된다[^19]. 애플리케이션이 `preStop`에서 기다리고 있어도 istio-proxy가 먼저 종료되면 요청이 닿지 못하므로, 이 정리 시간을 애플리케이션이 대기하고 마무리하는 시간보다 길게 잡아야 한다. 물론 정리 시간도 유예 시간 안에 들어가야 한다.

## 대기 시간을 정하는 방법

대기 시간을 정하려면 새 목록이 모든 Envoy에 전달되는 데 걸리는 시간을 알아야 한다. istiod는 이 시간을 두 메트릭으로 나누어 보여 준다. `pilot_debounce_time`은 첫 변화가 들어온 때부터 debounce를 마치고 push 큐에 넣을 때까지의 시간이다. `pilot_proxy_convergence_time`은 그 뒤 큐에서 기다렸다가 Envoy에 전송을 마칠 때까지의 시간이다[^20].

종료 중인 파드로 끝까지 요청을 보내는 것은 가장 늦게 목록을 받은 Envoy이므로, 두 메트릭은 평균이 아니라 p99처럼 늦은 쪽을 봐야 한다. 배포가 몰리는 시간대의 p99를 더한 값에서 시작하면 된다. 다만 p99보다 늦은 Envoy도 있고 worker가 사본을 바꾸는 시간은 메트릭에 들어 있지 않으므로, 대기 시간은 그보다 넉넉하게 잡는다.

Envoy 하나에 얼마나 늦게 반영되는지는 직접 볼 수도 있다. 아래 명령은 EndpointSlice의 상태와 클라이언트 Envoy 두 개가 가진 목록을 시각과 함께 반복해서 보여 준다. 명령을 띄워 놓고 다른 터미널에서 `reviews` 파드를 지운다.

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

EndpointSlice에서 그 파드의 `terminating`이 true로 바뀐 때부터 Envoy의 목록에서 주소가 빠질 때까지가 그 Envoy의 지연이다. 한 번의 삭제를 두 Envoy에서 함께 보기 때문에 반영되는 시각이 서로 다른지도 비교할 수 있다. 다만 명령을 반복하는 간격보다 짧은 차이나 worker마다의 차이는 이 방법으로 보이지 않는다.

파드의 종료가 메시의 모든 Envoy에 반영되는 순간은 언제일까? 마지막 worker가 사본을 바꾸는 순간이지만, 지금까지 살펴본 구성 요소 중에는 그 순간을 알 수 있는 것이 없다. istiod는 ACK까지만 확인하고, Envoy는 다른 Envoy의 상태를 모르고, 종료되는 파드는 어느 Envoy가 아직 자기 주소를 갖고 있는지 모른다. 모든 Envoy에 반영됐다는 신호를 기다릴 수 없으므로, 파드는 반영되고도 남을 만큼의 시간을 정해 두고 기다려야 한다.

[^1]: Kubernetes, "[EndpointSlices: Conditions](https://kubernetes.io/docs/concepts/services-networking/endpoint-slices/#conditions)".
[^2]: 1.31의 코드에서 확인한 동작이고, persistent session을 쓰는 서비스는 예외다. 종료 중인 엔드포인트를 빼는 이유는 스케일다운이나 롤아웃 중에 서비스가 비정상으로 보이지 않게 하기 위해서다. Istio, "[1.25 Change Notes](https://istio.io/latest/news/releases/1.25.x/announcing-1.25/change-notes/)".
[^3]: `PILOT_DEBOUNCE_AFTER`와 `PILOT_DEBOUNCE_MAX`의 기본값이다. Istio, "[pilot-discovery: Environment variables](https://istio.io/v1.31/docs/reference/commands/pilot-discovery/#envvars)".
[^4]: Istio, "[Sidecar](https://istio.io/v1.31/docs/reference/config/networking/sidecar/)".
[^5]: `PILOT_PUSH_THROTTLE`이고, 기본값 0은 istiod가 실행되는 머신의 크기에 맞춰 자동으로 정한다는 뜻이다. Istio, "[pilot-discovery: Environment variables](https://istio.io/v1.31/docs/reference/commands/pilot-discovery/#envvars)".
[^6]: Envoy, "[xDS REST and gRPC protocol](https://www.envoyproxy.io/docs/envoy/latest/api-docs/xds_protocol)".
[^7]: Istio, "[1.22 Upgrade Notes: Delta xDS on by default](https://istio.io/latest/news/releases/1.22.x/announcing-1.22/upgrade-notes/#delta-xds-on-by-default)".
[^8]: Istio 문서는 엔드포인트의 변경이 크게 최적화되어 있다고 설명하며, istiod 로그에는 `full=false`로 표시된다. 어떤 변경이 어느 쪽에 속하는지 정리한 목록은 찾지 못했다. Istio, "[Configuration Scoping](https://istio.io/v1.31/docs/ops/configuration/mesh/configuration-scoping/)".
[^9]: `-v 1`을 빼면 1.31에서는 구독 중인 타입만 나온다. 상태의 뜻은 Istio, "[Debugging Envoy and Istiod](https://istio.io/v1.31/docs/ops/diagnostic-tools/proxy-cmd/)".
[^10]: Istio, "[pilot-discovery: Metrics](https://istio.io/v1.31/docs/reference/commands/pilot-discovery/#metrics)".
[^11]: Envoy, "[Threading model](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/intro/threading_model)".
[^12]: Envoy, "[On eventually consistent service discovery](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/service_discovery#arch-overview-service-discovery-eventually-consistent)". 같은 문서는 active health check를 함께 쓰는 구성을 권장한다.
[^13]: `endpoint_stale_after`이고, 기본값 0은 만료되지 않는다는 뜻이다. Istio가 이 값을 따로 설정하는지는 문서에서 확인하지 못했다. Envoy, "[endpoint.proto](https://www.envoyproxy.io/docs/envoy/latest/api-v3/config/endpoint/v3/endpoint.proto)".
[^14]: Istio, "[Traffic Management: Retries](https://istio.io/v1.31/docs/concepts/traffic-management/#retries)".
[^15]: Kubernetes, "[Container Lifecycle Hooks](https://kubernetes.io/docs/concepts/containers/container-lifecycle-hooks/)".
[^16]: Istio의 기본 설정에서 Envoy가 이 연결을 언제 닫는지는 공식 문서에서 찾지 못했다.
[^17]: 1.31의 기본값은 노드의 kubelet 버전을 보고 자동으로 정하는 것이고, 1.31의 코드에서는 1.33 이상이어야 native sidecar로 띄운다. `kubectl get pod <pod> -o jsonpath="{.spec.initContainers[*].name}"`의 출력에 `istio-proxy`가 있으면 native sidecar다. Istio, "[1.27 Change Notes](https://istio.io/latest/news/releases/1.27.x/announcing-1.27/change-notes/)".
[^18]: Kubernetes, "[Sidecar Containers](https://kubernetes.io/docs/concepts/workloads/pods/sidecar-containers/#sidecar-containers-and-pod-lifecycle)".
[^19]: `terminationDrainDuration`이다. Istio, "[ProxyConfig](https://istio.io/v1.31/docs/reference/config/istio.mesh.v1alpha1/#ProxyConfig-termination_drain_duration)".
[^20]: 문서는 `pilot_proxy_convergence_time`을 설정이 바뀐 때부터 잰다고 설명하지만, 1.31의 코드는 debounce가 끝나고 큐에 넣는 때부터 전송을 마칠 때까지를 잰다. Istio, "[pilot-discovery: Metrics](https://istio.io/v1.31/docs/reference/commands/pilot-discovery/#metrics)".

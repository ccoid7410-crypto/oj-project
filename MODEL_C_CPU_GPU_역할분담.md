# C 모델 CPU·GPU 역할 분담과 동시 실행 인수인계

작성일: 2026-10-24, Asia/Seoul. 실제 실행 코드와 저장된 M5 벤치마크를 확인해 작성했다.

## 1. 핵심 구조

**같은 좌석 배치 후보를 CPU와 GPU가 서로 다른 물리 모델로 평가하고, 두 결과를 GPU에서 합쳐 보상값을 만든다.**

- CPU: 태양 위치·채광·빛 차폐·칠판 반사광.
- GPU: 교사 음성·소음 전파, GA 텐서 연산, 충돌 검사, 최종 보상 계산.
- 실행 방식: **수치 계산을 담당하는 Python 프로세스 하나 + 주 스레드 + CPU 작업 스레드 하나**.
- 동시 실행 구간: CPU 채광 작업을 먼저 제출하고, 주 스레드는 GPU 음향 작업을 진행한다. 두 결과가 모두 준비되면 합친다.

교실을 CPU용과 GPU용으로 나누거나, 서로 다른 GA 두 개를 독립 실행하는 방식은 아니다. CPU 모든 코어를 작업자로 사용하는 구현도 아니다.

`local_m5.py`로 시작하면 별도 부모 런처 프로세스가 자식 `run_c.py`를 기다릴 수 있다. 위의 “프로세스 하나”는 수치 평가를 수행하는 프로세스를 뜻한다. PyTorch·NumPy 내부 스레드까지 포함한 운영체제의 전체 스레드 수가 두 개라는 뜻도 아니다.

현재 실행 프로젝트의 루트:

```text
/Users/henry/Documents/Codex/2026-10-24/x20/outputs/fengshu_model_c_m5
```

이 문서의 상대 경로는 위 루트 기준이다. `model_a/`라는 이름이 남아 있는 일부 모듈은 A·B·C 공통 GA 엔진이다. C 선택은 `model_variant="C"` 설정과 C factory에서 처리한다.

## 2. 실제 역할 분담

| 작업 | 실행 위치 | 구현·자료형 | 담당 코드 |
|---|---|---|---|
| 설정·JSON 읽기, 데이터 선택, 초기 형상 구성 | CPU 주 스레드 | Python, 일부 NumPy | `model_a/catalog.py`, `model_a/run.py`, `model_b/noise.py` |
| 태양 고도·방위와 시간 시나리오 준비 | CPU | Python 부동소수점 | `model_c/solar.py` |
| 창 패치 적분, 직사광 통과 검사 | CPU 작업 스레드 | NumPy float64 | `model_c/daylight.py` |
| 책상·인체·가구에 의한 빛 차폐 | CPU 작업 스레드 | NumPy 상자 교차 검사 | `model_c/daylight.py`, `occupied_acoustics.py` |
| 창→칠판→책상/눈 반사광 | CPU 작업 스레드 | Lambert 확산 + 경험적 Phong 정반사 근사 | `model_c/daylight.py` |
| 교사와 소음원의 전파·반사·수음 | GPU | PyTorch float32, MPS | `model_b/physics.py`, `model_a/batch_physics.py` |
| 교차·변이·선택·엘리트 보존 | GPU 텐서 연산, CPU가 호출 순서 제어 | PyTorch | `model_a/ga_ops.py`, `model_a/run.py` |
| 책상 충돌·방 경계·문 앞 공간·방향 제한 | GPU | 배치 기하 마스크 | `model_a/ga_ops.py`, `model_c/constraints.py` |
| 음향·빛 점수 결합과 R2 집계 | GPU | PyTorch | `model_c/hybrid.py`, `model_a/rewards.py` |
| 세대 반복·오류 처리·시간 추정 | CPU 주 스레드 | Python | `model_a/run.py` |
| 체크포인트·CSV·JSON·SVG·HTML 저장 | CPU 주 스레드 | 필요할 때 GPU 결과 회수 | `model_a/run.py`, `model_a/reporting.py`, `model_c/reporting.py` |

“GPU에서 GA를 돌린다”는 말은 GA의 수치 연산을 GPU 텐서로 수행한다는 뜻이다. Python 세대 반복문과 파일 저장까지 GPU에서 수행하는 것은 아니다. 음향 모델도 초기 형상 구성은 CPU에서 하고, 전파·교차·반사·수음의 주요 수치 연산을 GPU에서 처리한다.

## 3. 후보 한 묶음의 실행 순서

입력 `layouts`는 GPU 텐서이며 모양은 `[P, N, 3]`이다.

- `P`: 이번에 평가할 후보 수. 기본 최대 4개.
- `N`: 학생용 책상 수. 데이터에 따라 20~26개.
- 마지막 축: 책상 중심 `x_m`, `y_m`, `angle_deg`.

짝꿍/3인 그룹 유전자를 실제 개별 책상 좌표로 변환한 뒤 평가기에 전달한다. CPU와 GPU는 **동일한 후보 좌표**를 사용한다.

```mermaid
flowchart TD
    A[GPU 후보 배치 P×N×3] --> B[CPU용 독립 좌표 복사]
    B --> C[CPU worker: 채광·차폐·칠판 반사]
    B --> D[주 스레드: GPU 음향 커널 호출]
    D --> E[GPU 음향 완료 동기화]
    C --> F[CPU future 결과 수신]
    E --> F
    F --> G[빛 지표를 GPU float32로 변환]
    G --> H[GPU에서 결합 점수·R2 fitness 계산]
    H --> I[다음 후보 묶음 또는 다음 세대]
```

아래는 실제 구현에서 시간 측정·예외 처리만 생략한 핵심 코드다.

```python
from concurrent.futures import ThreadPoolExecutor

_CPU_LIGHT_WORKERS = ThreadPoolExecutor(
    max_workers=1,
    thread_name_prefix="C-daylight",
)

@torch.inference_mode()
def evaluate_layouts(self, layouts):
    # CPU 작업 전용 후보 스냅샷.
    host_layouts = layouts.detach().cpu().numpy().copy()

    # 제출만 하고 기다리지 않는다.
    future = _CPU_LIGHT_WORKERS.submit(
        self.daylight.evaluate_layouts,
        host_layouts,
    )

    # CPU worker가 채광을 계산하는 동안 GPU 음향을 실행한다.
    values, stats = super().evaluate_layouts(layouts)
    synchronize(self.device)  # MPS: torch.mps.synchronize()

    # CPU가 아직 끝나지 않았으면 여기서 기다린다.
    light, info = future.result()

    for key in LIGHT_METRICS:
        values[key] = torch.as_tensor(
            light[key], device=self.device, dtype=self.dtype
        )

    weight = self.daylight.cfg["audio_weight"]
    values["combined_seat_score"] = (
        values["audio_score_u50"] ** weight
        * values["light_score"] ** (1 - weight)
    )
    return values, stats
```

실제 구현: [hybrid.py](/Users/henry/Documents/Codex/2026-10-24/x20/outputs/fengshu_model_c_m5/fengshu/model_c/hybrid.py)

`super().evaluate_layouts()`는 B의 `_MultiSourceKernel`을 호출한다. B는 교사 음성→복도 유입 등가 소음→실내 장비 소음 순으로 평가한다. **세 음원을 별도 Python 스레드에서 동시에 실행하는 것은 아니다.** 각 음원의 내부에서 후보·광선·물체·수음점을 GPU 텐서로 묶어 처리한다.

## 4. 동시 실행의 범위

같은 후보 묶음의 **CPU 채광과 GPU 음향을 겹쳐 실행**한다. NumPy의 네이티브 연산이나 GPU 작업이 실행되는 동안 다른 쪽도 진행할 수 있는 구조다. Python GIL이 있으므로 순수 Python CPU 반복문 두 개가 항상 별도 코어에서 병렬 실행된다는 뜻은 아니다.

시간을 단순화하면 다음과 같다.

```text
순차 처리: CPU 빛 계산 시간 + GPU 음향 경로 시간 + 이동/결합 비용
현재 구성: max(CPU 빛 계산 시간, GPU 음향 경로 시간) + 이동/대기/결합 비용
```

실제로는 GPU 명령 발행, GIL, 큐 대기, 동기화의 영향이 있어 위 식과 정확히 같지는 않다.

현재도 순서대로 처리하는 부분:

- 140개 교실은 하나씩 처리한다.
- 한 교실의 세대도 순서대로 진행한다.
- 기본 16개 후보 중 새 평가가 필요한 후보를 최대 4개씩 처리한다.
- CPU worker 내부는 후보와 시각을 순회하고, 내부 수식은 NumPy 배열 연산으로 처리한다.
- GPU 음향은 음원별로 순서대로 평가한다.
- 다음 후보 묶음은 현재 묶음의 CPU/GPU 결과를 결합한 뒤 시작한다. 여러 묶음을 미리 준비하는 이중 버퍼는 미구현이다.
- 동일 후보·이전 세대 후보의 fitness 재사용으로 물리 평가를 생략하기도 한다. 이 캐시는 CPU/GPU 동시 실행과 별개의 최적화다.

## 5. 데이터 이동과 정밀도

1. 원래 후보는 GPU float32 텐서다.
2. `detach().cpu()`로 CPU에서 읽을 수 있게 하고, `.numpy().copy()`로 worker 전용 배열을 만든다.
3. CPU의 `DaylightModel.evaluate_layouts()`는 `np.asarray(layouts, dtype=float)`로 NumPy float64 연산을 한다.
4. CPU가 돌려주는 것은 후보×좌석의 빛 지표 배열이다. GPU 음향의 모든 광선 중간값을 CPU에 내려 계산하는 방식이 아니다.
5. `torch.as_tensor(..., device="mps:0", dtype=torch.float32)`로 GPU에 돌려보내 음향 점수와 결합한다.

M5의 통합 메모리에서도 `.cpu()`, NumPy 복사, GPU 변환·동기화 비용이 사라지는 것은 아니다. 현재 구현은 명시적인 복사/변환을 사용하며, 무복사 공유 메모리 방식으로 구현하지 않았다.

`.copy()`는 worker가 읽는 좌표를 주 스레드의 후속 변경으로부터 분리한다. CPU worker와 GPU가 같은 가변 NumPy 버퍼를 수정하며 공유하지 않게 한 것이다.

## 6. CPU의 채광·칠판 반사 계산

`model_c/daylight.py`의 처리 순서:

1. 설정한 위치·시각·교실 방향에서 태양 방향을 계산한다.
2. 각 창을 기본 `4×3` 면적 패치로 나눈다.
3. 거리·창 입사각·수광면 각도·가시성을 이용해 확산광을 적분한다.
4. 수광점에서 태양 방향으로 나가는 선이 처음 닿는 교실 경계를 구하고, 그곳이 창인지 검사한다. 천장을 먼저 통과하는 선을 창을 통한 직사광으로 세지 않는다.
5. 후보별 책상·인체·고정 가구의 단순 상자 형상으로 빛 차폐를 검사한다. 모델상 수광점 자기 인체의 자기 차폐는 제외한다.
6. 칠판의 실내 쪽 전면을 기본 `6×4` 패치로 나누고 창→칠판→책상/눈의 1회 반사를 계산한다.
7. 시각별 결과를 평균·최악 시각 지표로 집계한다.

| CPU 출력 키 | 의미 |
|---|---|
| `desk_illuminance_lux` | 시각별 책상 조도의 평균 |
| `desk_min_time_lux`, `desk_max_time_lux` | 시각 간 최저/최고 책상 조도 |
| `direct_sun_eye_lux` | 눈 방향 평면에 입사하는 직사광 근사 |
| `board_specular_eye_lux` | 칠판 정반사 성분이 눈에 주는 조도 근사 |
| `board_peak_luminance_cd_m2` | 보이는 칠판 패치의 최대 방향별 휘도 근사 |
| `light_score` | 시각별 빛 점수의 평균 |
| `light_worst_time_score` | 최악 시각의 빛 점수 |

광학 계수는 음향 반사율과 별개다. 칠판은 Lambert 확산 + 경험적 Phong 정반사 근사이며, 출력은 DGP 눈부심 확률이 아니다. 방 전체 빛 다중반사, 칠판 글자 가독성, 외부 건물, 블라인드 등은 미구현이다.

## 7. GPU에서 계산하는 결합 보상

음향 좌석 점수:

```text
a_i = clip((U50_i + 10) / 30, 0, 1)
```

시각별 빛 점수:

```text
adequacy = min(E_desk / 300, 1) * min(2000 / max(E_desk, 1e-12), 1)
penalty  = 1 / (1 + E_board_specular_eye / 100 + E_direct_sun_eye / 1000)
light_score_at_time = adequacy * penalty
l_i = mean_over_times(light_score_at_time)
```

좌석 점수 결합과 공정성 집계:

```text
c_i = a_i^0.75 * l_i^0.25
J_C = 0.5 * mean(c_i)
    + 0.5 * mean(lowest ceil(0.1*N) c_i)
```

결합과 집계는 GPU에서 한다. 음향 단독 `audio_score_u50`은 보존하고, `combined_seat_score`라는 별도 키를 GA에 전달한다.

가중치·조도 범위·페널티 스케일은 **프로젝트 가정**이다. 학습한 값이나 법정 기준이 아니다. 결합 목적의 개선과 음향/칠판 반사 등 개별 지표의 변화는 따로 확인해야 한다.

## 8. 동기화·예외·난수

- MPS의 `synchronize()`는 `torch.mps.synchronize()`를 호출해 GPU 음향 완료를 기다린다.
- `future.result()`는 CPU 결과 수신과 CPU 예외 회수를 겸한다. CPU가 먼저 끝났으면 추가 대기가 짧다.
- GPU 예외가 나면 CPU future의 취소를 시도하고 예외를 상위로 전달한다. 이미 실행 중인 CPU 작업은 `cancel()`로 강제 종료되지 않을 수 있다.
- GPU를 사용할 수 없거나 음향 계산이 실패하면 CPU 음향으로 조용히 바꾸지 않는다. CPU 음향을 허용하는 private 클래스는 수치 기준선 테스트용이다.
- `PYTORCH_ENABLE_MPS_FALLBACK=0`을 사용한다. **의도적인 CPU 채광 처리와 미지원 GPU 연산의 암묵적 CPU fallback은 다르다.**
- MPS 난수는 `torch.mps.manual_seed()`를 쓰는 장치 공통 상태다. 현재 GPU 호출은 주 스레드에서 순서대로 제어한다. 여러 스레드가 GPU 평가를 동시에 하도록 바꾸려면 seed 간섭을 별도 설계해야 한다.
- `indexed_ray_bounce_v1`은 같은 장치/코드/설정에서 단건·후보 순서·묶음 크기 비교를 안정시킨다. CUDA와 MPS 사이의 완전히 동일한 난수·결과를 보장하지 않는다.
- GPU 커널 내부의 생존 광선 검사, energy budget 검사 등에 `.item()` 동기화도 존재한다. 음향 전체가 단일 비동기 커널인 것은 아니다.

## 9. M5 실측과 올바른 해석

근거: [hardware_benchmark_m5.json](/Users/henry/Documents/Codex/2026-10-24/x20/outputs/fengshu_model_c_m5/hardware_benchmark_m5.json)

조건: Apple M5 Pro, 시스템 메모리 64GiB, PyTorch 2.11.0, `mps:0`, 3음원, 음원/후보당 2000광선, 후보 4개.

| 측정 항목 | 저장값 |
|---|---:|
| 후보 4개를 단건으로 순차 평가 | 2.296862초 |
| 후보 4개를 묶어서 평가 | 0.975675초 |
| 위 두 처리 시간의 비율 | 2.354126배 |
| 마지막 묶음의 CPU 빛 계산 | 0.121090초 |
| 같은 묶음의 GPU 음향 경로 시간 | 0.968630초 |
| hybrid 내부 경과 시간 | 0.970397초 |
| 저장된 중첩 시간 추정 하한 | 0.119323초 |
| 단건/묶음 최대 지표 오차 | 검사한 모든 지표에서 0 |

**2.35배는 단건 4회와 후보 4개 일괄 평가의 비교다. CPU/GPU 동시 실행만의 가속 효과를 분리한 실험이 아니다.** 단건 쪽도 동일한 hybrid 평가기를 사용한다. 동시 실행 자체의 이득을 검증하려면 동일 묶음 크기에서 CPU→GPU 순차 실행 버전과 비교해야 한다.

시간 필드의 정확한 의미:

- `cpu_light_seconds`: CPU 함수 안에서 측정한 경과 시간. worker 큐 대기를 직접 재는 값은 아니다.
- `gpu_audio_seconds`: 주 스레드가 GPU 음향 경로를 호출한 시점부터 GPU 동기화 완료까지. Python 명령 발행·대기도 포함하며 순수 GPU 커널 점유 시간이 아니다.
- `hybrid_wall_seconds`: 입력 CPU 복사부터 결과 수신·빛 지표의 GPU 변환·결합 연산 발행까지의 내부 시간. 반환 직전에 결합 연산 전체를 다시 동기화하는 구현은 아니다.
- `overlap_seconds_lower_bound`: `max(0, cpu_light_seconds + gpu_audio_seconds - hybrid_wall_seconds)`. CPU 타이머에서 계산한 보조 추정치이며 Metal profiler의 실행 타임라인 측정이 아니다.
- 외부 벤치마크는 반환 후 GPU를 다시 동기화해 전체 시간을 측정한다. 따라서 일괄 평가 시간과 hybrid 내부 시간의 측정 범위가 약간 다르다.
- 내부 시간은 후보 수로 나눈 같은 값을 각 후보의 통계 텐서에 넣는다. 후보마다 독립적으로 시간을 잰 결과는 아니다. 벤치마크 JSON은 이를 합산해 묶음 시간을 기록한다.

`recommended_max_memory()`는 통합 메모리의 권장 GPU 작업 영역이며 독립 VRAM 용량이 아니다. 이 벤치마크 비율을 140교실 전체의 속도 향상 보장으로 사용하지 않는다.

## 10. 설정·결과·재개

| 항목 | 현재 값 |
|---|---|
| GA | 후보 16개, 24세대 |
| 후보 묶음 | 최대 4개, 최종 baseline/best는 최대 2개 |
| 탐색 광선 | 음원당 2000개 |
| 최종 광선 | 음원당 32000개, 독립 seed 101/202/303 |
| CPU worker 수 | 1 |
| GPU/CPU 빛 자료형 | float32 / float64 |
| 장소·시각 | 가정한 서울, 2026-10-24 09/12/15시, UTC+09:00 |
| 창 방향 | 왼쪽 창 남향 가정. 광 계산에서 방 +y 방향을 270도로 적용 |
| 책상 정면 제한 | ±15도, 설계 가정 |
| 시간 예측 자동 중단 | 기본 비활성. pilot만 의도적으로 한 교실 후 정지 |

설정 파일: `configs/model_c_m5.json`, `configs/model_c_light.json`, `configs/model_b_noise.json`.

실행 진입점: `run_c.py` / `local_m5.py`. 결과 폴더: `runs/c_m5_b4/`.

주요 저장물:

- `manifest.json`: 코드·음향/빛/소음 조건·선택 데이터의 서명.
- `status.json`, `summary.csv`, `summary.json`, `report.html`: 진행과 집계.
- `samples/<ID>/checkpoint.pt`: 평가를 끝낸 세대 경계의 GA 상태. 신경망 가중치가 아니다.
- `final_evaluations.json`: 독립 음향 seed별 좌석 지표와 CPU/GPU 시간.
- `light_model.json`: 태양 방향·패치·적용한 광학 가정.
- `light_evaluations.json`: 초기/최적 배치의 시각별 CPU 빛 결과.
- `light_comparison.svg`, `best_per_seat.csv`: 빛·칠판 반사 비교와 좌석별 값.

빛 계산은 음향 난수 seed에 의존하지 않는다. 시각별 상세 출력은 별도 CPU 계산으로 저장한다. 최종 음향 seed별 hybrid 평가에서도 CPU 빛 계산을 다시 하며, 현재 seed 사이의 빛 전용 캐시는 없다.

코드나 설정을 바꾸면 기존 체크포인트 재개를 거부한다. 실행 중인 코드를 직접 고치지 말고, 새 실험은 별도 복사본과 결과 폴더에서 진행한다. 이 문서는 실행 코드를 수정하지 않고 별도 파일로 작성했다.

## 11. 다른 에이전트의 확인 순서

1. [hybrid.py](/Users/henry/Documents/Codex/2026-10-24/x20/outputs/fengshu_model_c_m5/fengshu/model_c/hybrid.py): CPU future 제출, GPU 호출, 동기화, 결과 결합.
2. [daylight.py](/Users/henry/Documents/Codex/2026-10-24/x20/outputs/fengshu_model_c_m5/fengshu/model_c/daylight.py): CPU 빛 모델의 입력·출력과 근사 범위.
3. [model_b/physics.py](/Users/henry/Documents/Codex/2026-10-24/x20/outputs/fengshu_model_c_m5/fengshu/model_b/physics.py), [batch_physics.py](/Users/henry/Documents/Codex/2026-10-24/x20/outputs/fengshu_model_c_m5/fengshu/model_a/batch_physics.py): GPU 다중 음원 평가.
4. [run.py](/Users/henry/Documents/Codex/2026-10-24/x20/outputs/fengshu_model_c_m5/fengshu/model_a/run.py): C factory 선택, 결합 점수 선택, 최종 평가와 체크포인트 서명.
5. 이식할 장치에서 실제 GPU를 확인하고 단건/묶음 일치, CPU 빛 기준선 일치, 에너지 보존, 재개를 검증한다. GPU 메모리 사용량만으로 GPU 수치 연산을 입증하지 않는다.

아래는 별도 검증 시간에 쓰는 명령이다. 실행 중인 장시간 작업과 겹쳐 벤치마크 시간을 측정하지 않는다.

```bash
PYTORCH_ENABLE_MPS_FALLBACK=0 python3 -m fengshu.model_a.benchmark_batch \
  --config configs/model_c_m5.json \
  --device mps:0 \
  --batch-size 4 \
  --out runs/c_benchmark.json
```

인수인계 시 유지할 핵심은 **같은 후보의 독립 스냅샷, CPU/GPU 책임 분리, 합류 후 동일 보상 계산, GPU 난수 일관성, 실측과 추정의 구분**이다. 이후 빛 계산 캐시·동기화 감소·묶음 크기 조정 등을 검토할 수 있지만, 현재 구현에서 이미 달성한 최적화로 설명해서는 안 된다.

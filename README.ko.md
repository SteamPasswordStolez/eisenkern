# EISENKERN (아이젠케른)

평범한 three.js 장면을 WebGPU로 그리는 엔진입니다. 재질은 three.js의 WebGL 렌더러로 그렸을 때와 같은 모습으로 나옵니다.

[English](README.md)

![아이젠케른으로 그린 예제 장면](docs/example.webp)

**[예제를 브라우저에서 바로 열기](https://steampasswordstolez.github.io/eisenkern/)**: 같은 장면을 아이젠케른과 three.js로 번갈아 그려 볼 수 있습니다.
**[내 그래픽 카드에서도 똑같이 그리는지 알아보기](https://steampasswordstolez.github.io/eisenkern/test/)**: 1분쯤 걸립니다.

## 왜 만들었나

[Strikegy](https://strikegy.xyz)는 브라우저에서 바로 하는 1인칭 슈팅 게임이고, three.js로 만들었습니다. 한 맵에서 많게는 128명이
싸우는데, WebGL로 그리자니 프로세서가 너무 바빴습니다. 프레임마다 장면 전체를 훑으면서 물체와 재질 하나하나에 바뀐 것이 있는지 묻고,
무엇이 화면에 들어오는지 고르고, 그릴 것을 그래픽 카드에 하나씩 시켜야 했기 때문입니다.

WebGPU를 쓰면 이 일이 대부분 가벼워지고, three.js에도 WebGPU 렌더러가 따로 있습니다. 하지만 그 렌더러는 `onBeforeCompile`로 고친
재질과 GLSL로 쓴 `ShaderMaterial`을 받지 않습니다. 게임에는 둘 다 아주 많았고, 전부 새로 쓰고 싶지는 않았습니다. 그래서 아이젠케른은
three.js의 장면과 재질과 셰이더를 그대로 두고, 그 밑에서 프레임이 그래픽 카드까지 가는 길만 바꿉니다. 이제 막 시작하는 프로젝트라면
three.js의 `WebGPURenderer`가 더 나은 선택일 것입니다.

## 어떻게 그리나

```text
three.js 장면
  -> 숨은 THREE.WebGLRenderer: 재질마다 GLSL을 써 줍니다. 그리지는 않습니다.
  -> 번역기(naga, wasm): 워커에서 WGSL로 옮기고, 다음 방문 때 쓰려고 담아 둡니다.
  -> EISENKERN: 그래픽 카드가 보이는 것을 고르고, 간접 그리기를 하고, 녹화해 둔 명령을 다시 씁니다.
  -> WebGPU 캔버스
```

three.js의 렌더러는 물어보면 답해 주는 역할로만 페이지에 남습니다. 장면을 그리는 일은 없고, 이 물체라면 어떤 셰이더를 쓰겠느냐는 물음에만
답합니다. 그래서 빛과 안개와 톤 매핑은 물론 직접 고친 셰이더까지 three.js에서와 같은 모습으로 나옵니다. 예제에서 두 그림은 물체의
가장자리에서만 조금 다릅니다. 그다음은 엔진이 WebGPU로 그립니다. 큰 묶음은 컴퓨트 셰이더가 보이는 것만 골라서 간접 그리기(indirect draw)
몇 번으로 끝냅니다. 지난 프레임에서 바뀌지 않은 것은 다시 묻지도 보내지도 않고, 그리는 명령은 렌더 번들에 담아 둔 것을 다시 씁니다.

자세한 이야기는 [docs/how-it-works.md](docs/how-it-works.md)에 있습니다(영어). 엔진만이 아니라 게임 화면 전체를 그리는 기법 45가지와
그것으로 번 시간, 해 보고 버린 것 26가지는 [docs/techniques.ko.md](docs/techniques.ko.md)에 한국어로 모았습니다.

## 바로 써 보기

저장소를 내려받아 예제를 켜 보세요. 돌 12,000개로 지은 마을을 아이젠케른과 three.js의 렌더러 가운데 고른 쪽으로 그리고, 얼마나 걸리는지
구석에 적어 줍니다.

```bash
npm install
npm run dev
```

코드는 three.js와 거의 같습니다.

```ts
import * as THREE from 'three';
import { Eisenkern } from 'eisenkern';

const canvas = document.querySelector('canvas')!;
const engine = await Eisenkern.create({ canvas, antialias: true }); // WebGPU가 없으면 EisenkernUnsupported를 던집니다
engine.toneMapping = THREE.ACESFilmicToneMapping;
engine.setSize(innerWidth, innerHeight, devicePixelRatio);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(60, innerWidth / innerHeight, 0.1, 200);
camera.position.set(3, 2, 4);
camera.lookAt(0, 0, 0);

const sun = new THREE.DirectionalLight(0xffffff, 3);
sun.position.set(5, 8, 3);
const box = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial({ color: 0xb5651d }));
scene.add(sun, new THREE.HemisphereLight(0xbfd4ff, 0x404030, 1), box);

await engine.ready(scene, camera); // 안 불러도 됩니다. 셰이더와 파이프라인을 첫 프레임이 아니라 지금 만듭니다

requestAnimationFrame(function frame(time) {
  box.rotation.y = time / 1000;
  engine.render(scene, camera);
  requestAnimationFrame(frame);
});
```

WebGPU를 쓸 수 있는지는 `await Eisenkern.supported()`로 알아봅니다. 쓸 수 없는 곳에서는 같은 장면을 `THREE.WebGLRenderer`로 그리면 됩니다.

큰 장면이라면 두 가지가 가장 도움이 됩니다.

* 되풀이되는 것은 `BatchedMesh`에 담으세요. 보이는 것을 고르고 그리는 일을 그래픽 카드가 알아서 합니다.
* 다 지은 맵처럼 이제 움직이지도 바뀌지도 않는 것에는 `freeze(object)`를 불러 주세요(장면에 바로 넣은 물체여야 합니다). 그 행렬과 재질과
  명령을 그대로 둡니다.

```ts
import { freeze } from 'eisenkern';

scene.add(level);
freeze(level);
```

옵션과 멤버, 기본값은 [src/index.ts](src/index.ts)에 적혀 있습니다.

### 내 프로젝트에서 쓰기

npm에는 올리지 않았습니다. 꾸러미로 묶어서 설치해 주세요. 폴더를 그대로 설치하면 three.js가 둘이 됩니다.

```bash
npm install && npm run build && npm pack                      # 여기서: eisenkern-1.1.1.tgz가 나옵니다
npm install three@0.186.1 ../eisenkern/eisenkern-1.1.1.tgz    # 내 프로젝트에서
```

Vite로 시험했습니다. 다른 번들러라면 `new Worker(new URL(...))`를 알아들어야 합니다.

## 그리는 것과 못 그리는 것

| | |
| --- | --- |
| **물체** | `Mesh`(재질이 여럿이어도 됩니다), `InstancedMesh`, `BatchedMesh`, `SkinnedMesh`, 모프 타깃, `LOD`, `Sprite`, `Points`, `Line`, `LineSegments`, `LineLoop`, 점선 |
| **재질** | `MeshStandardMaterial`, 투과(transmission)를 뺀 `MeshPhysicalMaterial`, Lambert, Phong, Basic, Toon, Normal, Matcap, `ShadowMaterial`, GLSL로 쓴 `ShaderMaterial`, `onBeforeCompile`로 고친 재질 |
| **맵** | 색, 노멀, 범프, 디스플레이스먼트, 거칠기, 금속성, 앰비언트 오클루전, 발광, 라이트맵, 스페큘러, 알파. `scene.environment`는 등장방형(equirectangular) 그림이나 `engine.webgl`을 넘긴 `PMREMGenerator`로 만든 것 |
| **빛** | 앰비언트, 헤미스피어, 디렉셔널, 포인트, 스포트 라이트, `RectAreaLight`, `LightProbe`. 디렉셔널과 스포트 라이트의 그림자(PCF). `Fog`와 `FogExp2` |
| **그 밖에** | three.js에 있는 톤 매핑 전부, 투명과 블렌딩, `alphaTest`, 레이어, `renderOrder`, 직교 카메라, 4배 안티에일리어싱 |

하나마다 작은 장면을 만들어 이 엔진과 three.js의 렌더러로 그리고, 픽셀 하나하나를 견줍니다. 그리는 도중에 바꾸는 장면과 먼저 얼려 두는 장면도
많습니다. 아래의 그래픽 카드 둘에서는 125개가 모두 똑같이 나옵니다. 반올림에서 생기는 차이가 있고, 선은 한 픽셀 옆에 놓일 수 있습니다.

견주는 일은 이 저장소에 있는 페이지가 합니다. [바로 열어 보거나](https://steampasswordstolez.github.io/eisenkern/test/), `npm run dev`를 켜고
`/test/`로 가면 됩니다. 쓰고 계신 그래픽 카드에서 무엇이 다르게 나오는지 보여 주고, 끝에 복사할 한 줄을 적어 줍니다. 다른 것이 있으면 그 한 줄을
[이슈](https://github.com/SteamPasswordStolez/eisenkern/issues)에 붙여 주세요. 가장 큰 도움이 됩니다.

아직 못 그리고, 앞으로도 못 그릴 수 있는 것입니다.

* 단색이 아닌 `scene.background`
* 렌더 타깃, `EffectComposer` 같은 후처리, `scene.overrideMaterial`
* 투과 재질, VSM 그림자, 포인트 라이트의 그림자(빛은 나옵니다)
* 압축 텍스처, 큐브 텍스처, 스텐실, 클리핑 평면, 와이어프레임(채워서 그립니다)
* WebXR
* TSL과 노드 재질(이것은 three.js의 `WebGPURenderer`가 맡는 일입니다)

장면이 이런 것을 쓰면 대부분 콘솔에 한 번 알려 줍니다. 셰이더를 번역하지 못한 재질은 빼고 그리고, 어느 재질인지도 알려 줍니다.

## 필요한 것

* **WebGPU를 쓸 수 있는 브라우저.** 숨은 렌더러 때문에 WebGL 2도 있어야 합니다. 게임은 컴퓨터의 크롬과 엣지, 그리고 같은 뿌리에서 나온
  브라우저에서만 이 엔진을 쓰고, 다른 곳에서는 three.js로 그립니다. 그러니 다른 브라우저와 휴대폰에서는 거친 데가 있을 수 있습니다.
* **정확히 three.js 0.186.1.** 엔진이 three.js의 안쪽 함수를 직접 부르는데, 그쪽은 버전마다 달라질 수 있습니다.
* **페이지에 three.js는 하나만.** 엔진을 불러오면 three.js의 프로토타입을 고칩니다. 무엇이 바뀌었는지 들으려는 것입니다.

## 솔직한 상태

게임 하나를 위해 만든 엔진입니다. 여기 있는 것은 그 가운데 혼자 설 수 있는 부분입니다. 게임은 그림자, 효과, 업스케일러까지 따로 넣은 더 큰
엔진으로 그립니다.

* 쓰는 방법은 앞으로 바뀝니다. 갑자기 바뀔 수도 있으니 쓰는 버전을 고정해 두세요.
* 지원을 약속드리지는 못합니다. 이슈와 풀 리퀘스트에 답이 아주 늦거나 없을 수 있습니다.
* 게임 밖에서는 아직 거의 써 보지 못했습니다. 여기 있는 부분은 윈도우에서 그래픽 카드 둘로만 돌려 보았습니다. GTX 1660 Ti는
  엣지로, 인텔 UHD 630은 크로미움으로요. 게임에 든 더 큰 엔진은 M2 Max 맥에서도 돌아가는 것을 보았습니다. 예제를 보고, 가진 장면에 써 보고, `WebGLRenderer`와 견주어 본 다음에 믿어 주세요.

## 숫자

2027년 1월 1일에 온라인에 있던 게임(2.1.1)을 three.js의 WebGL 2 렌더러와 아이젠케른으로 번갈아 그려서 쟀습니다. 재의 섬 맵, 64대64, 매우 높음,
1920x1080입니다. 그래픽 카드의 시간은 GTX 1660 SUPER에서 두 번 이상씩, 프로세서의 시간은 Xeon E5-2643 v4가 든 다른 컴퓨터에서 세 번씩 쟀습니다.

| 한 프레임 | three.js, WebGL 2 | EISENKERN |
| --- | --- | --- |
| 그래픽 카드, 평균 | 4.7 ms | 3.9 ms |
| 그래픽 카드, 가장 느린 1% | 5.9 ms | 4.9 ms |
| 프로세서, 그리라고 시키는 일 | 5.8 ms | 4.4 ms |
| 프로세서, 화면 쪽 일 전체 | 8.1 ms | 6.9 ms |
| 삼각형 | 190만 | 185만 |
| 그리라고 시킨 횟수 | 163 | 497 |

그날까지 이 표에는 그래픽 카드의 가장 느린 1%가 14.0 ms와 5.4 ms로 적혀 있었습니다. 우리에게 유리하게 틀린 값이었습니다. WebGL의 타이머는 카드가
다음 명령을 기다리는 시간까지 세는데, 아이젠케른은 한 프레임을 한 번에 넘겨서 기다릴 일이 없기 때문입니다. 지금은 프레임마다 카드에 다른 일을 더
주어, 카드가 기다리지 않고 양쪽 모두 같은 클럭으로 돌게 하고 잽니다.

읽을 때 알아 두면 좋은 것이 있습니다. 게임에 들어 있는 엔진 전체로 잰 값이지, 여기 있는 부분만으로 잰 값이 아닙니다. three.js 쪽에도 게임이 따로
만든 지름길이 들어 있습니다. 그래픽 카드가 얻는 것은 카드에 따라 다릅니다. GTX 1060 3GB로 다른 맵에서 한 번 재어 보니 아이젠케른이 카드를 10% 더
썼습니다. 그리라고 시킨 횟수는 세는 법이 다릅니다. three.js는 `BatchedMesh` 하나를 몇 번에 나누어 그리든 한 번으로 세고, 엔진은 나눈 만큼 다
셉니다. 모든 코어를 합치면 프로세서가 하는 일은 양쪽이 비슷했습니다.

언제나 빨라지는 것도 아닙니다. 예제 장면에서 페이지가 할 일은 한 프레임에 8 ms에서 0.3 ms로 줄지만(Xeon E5-2643 v4), 그래픽 카드는
three.js의 렌더러로 그릴 때보다 더 오래 걸립니다. RTX 3060에서는 1.7 ms가 2.1 ms가 되고, 프로세서에 딸린 내장 그래픽인 인텔 UHD 630에서는 3분의 1쯤 더 걸립니다. UHD 630에서는 대부분
그리는 순서 때문이고, `gpuCulling: false`로 하면 three.js처럼 페이지가 순서를 정합니다. 물체가 몇십 개뿐인 장면은 이 엔진으로 얻을 것이 아예
없습니다. 예제를 켜면 내 컴퓨터에서 둘이 얼마나 걸리는지 나오는데, 페이지의 시간을 믿어 주세요. three.js 쪽 카드의 시간에는 기다린 시간도 들어
있어서 실제보다 길게 나옵니다.

## 어디서 배웠나

* 깊이 피라미드를 써서 가려진 것을 두 단계로 빼기, 컴퓨트 셰이더가 고른 것을 그대로 그리기: "GPU-Driven Rendering Pipelines", 유비소프트와 레드링크스,
  [SIGGRAPH 2015](https://advances.realtimerendering.com/s2015/aaltonenhaar_siggraph2015_combined_final_footer_220dpi.pdf)
* 그 피라미드를 적은 패스로 만들기: AMD의 FidelityFX Single Pass Downsampler
* 장면을 트리 대신 평평한 배열로 두기: "Culling the Battlefield", DICE, GDC 2011
* 그리기 전에 바뀐 것을 한꺼번에 넘겨받기: 데스티니 렌더러의 "extract" 단계, 번지, GDC 2015
* 명령을 한 번 만들어 두고, 바뀌었다는 말이 있을 때만 버리기: 언리얼 엔진의 cached mesh draw commands
* 작은 버퍼 여럿 대신 큰 버퍼 몇 개: "Approaching Zero Driver Overhead", GDC 2014
* 바뀌는 값과 안 바뀌는 값을 따로 두기: 유니티의 SRP Batcher, 언리얼과 프로스트바이트의 프레임 블록
* 셰이더와 재질과 빛: [three.js](https://threejs.org). 번역: [wgpu](https://github.com/gfx-rs/wgpu) 프로젝트의 naga

## 라이선스

MIT입니다([LICENSE](LICENSE)). 다른 사람이 만든 것과 그 라이선스는 [THIRD_PARTY.md](THIRD_PARTY.md)에 모아 두었습니다. 번역기의 소스는
[shaderxlate/](shaderxlate/)에 있습니다.

브라우저 FPS [Strikegy](https://strikegy.xyz)를 위해, AI의 도움을 많이 받아 만들었습니다(대부분 Claude, 일부는 GPT). 아이젠케른(Eisenkern)은 독일어로 코일 속의
철심을 뜻합니다.

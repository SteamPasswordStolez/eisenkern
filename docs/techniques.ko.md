# Strikegy는 어떻게 그리나

브라우저 게임 하나의 화면 뒤에 있는 기법을 모은 글입니다. 기법마다 무엇에 쓰는지, 우리는 어떻게 만들었는지, 몇 밀리초를 벌었는지 적었습니다. 해 보고 버린 것도 따로
모았습니다.

[English](techniques.md)

[Strikegy](https://strikegy.xyz)는 브라우저에서 바로 하는 1인칭 슈팅 게임입니다. TypeScript와 three.js로 만들었고, 화면은 직접
만든 WebGPU 엔진 [EISENKERN](https://github.com/SteamPasswordStolez/eisenkern)(아이젠케른)이 그립니다. 작게 그린
화면을 크게 키우는 업스케일러 [GUSS](https://github.com/SteamPasswordStolez/guss)도 직접 만들었습니다. 아래에 나오는 생각은 거의
다 남에게서 배운 것입니다. 다른 분들께 쓸모가 있다면 그 기법들이 실제 게임에서, 사람들이 정말로 쓰는 그래픽 카드에서 어떻게 움직였는지일 것입니다. 작업의 많은 부분은
AI와 함께 했습니다(대부분 Claude, 일부는 GPT).

## 읽기 전에

**다섯 가지만 기억한다면**

1. 패스나 그리기 명령을 통째로 없애면 거의 언제나 빨라졌습니다. 그 안의 계산을 조금씩 깎는 일은 대부분 소용이 없었습니다([9장](#9-해-보고-버린-것)).
2. 무언가를 가볍게 만들기 전에 먼저 아예 빼고 재 보세요. 그 차이가 얻을 수 있는 전부입니다.
3. 좋은 카드와 약한 카드는 시간을 쓰는 곳이 다릅니다. 한쪽에 이득인 것이 다른 쪽에는 손해일 수 있습니다.
4. 멈춰 있는 화면은 지난 프레임을 기억하는 기법의 잘못을 모두 숨깁니다.
5. 차이가 없다고 나온 실험은 아예 돌지 않았을 수도 있습니다. 새 길로 간 것이 몇 개인지 세어 보세요.

**코드가 있는 곳.** 항목마다 적어 두었습니다. *엔진*과 *GUSS*는 공개 저장소이고, 해당 파일의 링크가 있습니다. *게임 전용*은 코드를 공개하지 않는
부분이라, 방법만 될 수 있는 대로 자세히 설명했습니다.

**숫자**는 모두 우리 기록에서 가져왔습니다. 화살표 양쪽만 서로 비교해 주세요. 그 둘은 같은 기기에서 번갈아 가며 잰
값입니다([42번](#42-번갈아-재고-프레임끼리-비교하기-abba)). 따로 적지 않았다면 뜻은 이렇습니다.

| 이렇게 적으면 | 이런 뜻입니다 |
| --- | --- |
| UHD 630 | 노트북의 Core i7-9750H에 들어 있는 내장 그래픽, *중간* 화질, 1728 x 972 |
| 1660 Ti | GTX 1660 Ti, 같은 노트북이나 데스크톱, *매우 높음* 화질, 1920 x 1080 |
| 1660 SUPER | GTX 1660 SUPER, 데스크톱, *매우 높음* 화질, 1920 x 1080 |
| ± | 여러 번 잰 값이 서로 벌어진 정도 |

장면은 게임의 맵입니다. 철문 주둔지(Iron Gate, 마을, 12대 12), 재의 섬(Ashfall, 숲이 있는 섬, 64대 64), 우한(한 변이 4 km인 땅의
도시), 리옹(들판과 마을), 아르덴(눈과 가문비나무)이 나옵니다.

*참고한 자료*는 우리가 그 기법을 배운 곳입니다. 기록에 출처가 남아 있지 않은 기법에는 *더 읽을거리*로 좋은 글을 달았습니다.

**차례**

1. [프로세서를 쉬게 하기](#1-프로세서를-쉬게-하기) (1번부터 6번)
2. [그래픽 카드의 일 줄이기](#2-그래픽-카드의-일-줄이기) (7번부터 14번)
3. [빛](#3-빛) (15번부터 21번)
4. [표면](#4-표면) (22번부터 28번)
5. [움직이는 것과 부서지는 것](#5-움직이는-것과-부서지는-것) (29번부터 33번)
6. [가장자리와 업스케일링](#6-가장자리와-업스케일링) (34번부터 38번)
7. [로딩과 끊김](#7-로딩과-끊김) (39번부터 41번)
8. [재는 법](#8-재는-법) (42번부터 45번)
9. [해 보고 버린 것](#9-해-보고-버린-것)

---

## 1. 프로세서를 쉬게 하기

브라우저에서는 스레드 하나가 게임을 돌리고, 무엇을 그릴지 정하고, 그리라는 명령까지 내립니다. 병사가 128명인 맵에서 발목을 잡은 것은 그래픽 카드가 아니라 이
스레드였습니다.

### 1. 셰이더 번역 (GLSL에서 WGSL로, naga)

셰이더는 화소의 색을 정하는 작은 프로그램입니다. WebGPU는 WGSL로 쓴 셰이더를 받는데, three.js와 우리가 고친 셰이더는 모두 GLSL입니다.

`WebGLRenderer` 하나를 숨은 캔버스에 두되 장면은 그리게 하지 않습니다. 이 물체라면 어떤 프로그램을 쓰겠느냐고 묻기만 합니다. 받은 GLSL을 전처리하고,
흩어진 유니폼을 얼마나 자주 바뀌는지에 따라 세 묶음(패스, 재질, 물체)으로 모은 다음, WebAssembly로 컴파일한 번역기 naga가 워커에서 WGSL로 옮깁니다.
결과는 IndexedDB에 담아 둡니다.

**효과:** 셰이더가 같으니 재질이 three.js에서와 똑같이 보입니다. 카드 두 장에서 엔진이 지원하는 시험 장면 125개를 그려 보니 반올림만큼만 달랐습니다.

**겪은 문제:** naga는 WGSL의 낱말과 겹치거나 숫자로 끝나는 변수의 이름을 바꿉니다. `self`라는 유니폼이 `self_`가 되는 바람에 값을 넣을 자리를 못
찾았고, 오류도 없이 0으로 남았습니다. 이름은 번역이 끝난 글에서 읽어야 합니다.

*엔진:* [src/translate.ts](https://github.com/SteamPasswordStolez/eisenkern/blob/main/src/translate.ts),
[src/glsl.ts](https://github.com/SteamPasswordStolez/eisenkern/blob/main/src/glsl.ts),
[shaderxlate/](https://github.com/SteamPasswordStolez/eisenkern/tree/main/shaderxlate).
*사용한 것:* [naga](https://github.com/gfx-rs/wgpu/tree/trunk/naga).

### 2. 한 번만, 바뀐 것만 묻기 (평평한 배열과 변경 알림)

렌더러는 무엇을 그리기 전에 텍스처와 정점 속성마다 바뀌었는지 묻습니다. 재의 섬에서는 한 프레임에 텍스처 1,100번, 속성 900번을 물었는데 정말로 바뀐 것은 열 개
남짓이었습니다.

그래서 장면을 평평한 배열에 늘어놓고, 물체가 들어오거나 나갈 때만 다시 정리합니다. 보이는 물체에게는 프레임마다 한 번만 묻고 모든 패스가 그 답을 함께 씁니다.
`needsUpdate`나 `add` 같은 메서드에는 알림을 끼워 넣어, 무언가 바뀌면 그것을 쓰는 재질과 지오메트리에만 표시가 남습니다. 유니폼 값은 달라진 구간만
보냅니다.

**효과** (Core i5-8500): 평평한 배열과 건물 부품의 인스턴싱을 함께 넣어 페이지의 한 프레임이 철문 주둔지에서 5.86 → 5.29 ms, 재의 섬에서
6.06 → 5.21 ms가 됐습니다. 알림만 따로 쟀을 때는 그리기에 드는 시간이 4.11 → 3.68 ms가 됐습니다.

**겪은 문제:** 처음에는 모든 텍스처의 변경을 숫자 하나로 셌습니다. 경기 중에는 매 프레임 무언가가 바뀌므로 모든 재질이 다시 확인하러 나섰습니다.

*엔진:* [src/sceneIndex.ts](https://github.com/SteamPasswordStolez/eisenkern/blob/main/src/sceneIndex.ts),
[src/stock.ts](https://github.com/SteamPasswordStolez/eisenkern/blob/main/src/stock.ts),
[src/changeWatch.ts](https://github.com/SteamPasswordStolez/eisenkern/blob/main/src/changeWatch.ts),
[src/uniformStore.ts](https://github.com/SteamPasswordStolez/eisenkern/blob/main/src/uniformStore.ts).
*참고한 자료:* [Culling the Battlefield](https://www.slideshare.net/DICEStudio/culling-the-battlefield-data-oriented-design-in-practice) (D. Collin, DICE, GDC 2011),
[언리얼의 메시 그리기 과정](https://dev.epicgames.com/documentation/en-us/unreal-engine/mesh-drawing-pipeline-in-unreal-engine),
[유니티의 SRP Batcher](https://unity.com/blog/engine-platform/srp-batcher-speed-up-your-rendering).

### 3. 렌더 번들

바뀐 것이 하나도 없어도 그리기 명령은 프레임마다 처음부터 다시 내려야 합니다.

몇 프레임 동안 그대로인 그리기는 렌더 번들(미리 녹화해 둔 명령 묶음)에 담아 두고 다시 틉니다. 번들에는 값이 아니라 버퍼의 자리가 들어가므로, 번들로 그리는 물체도
움직일 수 있습니다. 얼려 두었다고 알려 준 물체는 쳐다보지도 않습니다. 바뀐 것을 세는 숫자 하나가 그대로면 그 번들을 통째로 넘깁니다. 게임에서는 보이는 것의 목록을
둘레 25 cm, 2.3도 안의 모든 시점에 맞게 만들어서, 걷는 동안에도 몇 프레임씩 그대로 씁니다.

**효과** (철문 주둔지, 세 장면 평균): 월드 패스에서 하나씩 내리는 그리기가 584번에서 75번으로, 페이지의 한 프레임이 5.42에서 5.04 ms로 줄었습니다.
다만 쉬지 않고 돌릴 때의 프레임 수는 늘지 않았습니다. 교전 장면에서는 페이지가 크롬의 GPU 프로세스를 기다리고 있었습니다.

**겪은 문제:** 이 기능은 이틀 동안 꺼져 있었는데도 시험은 모두 통과했습니다([45번](#45-스위치가-정말-켜져-있었나)).

*엔진:* [src/engine.ts](https://github.com/SteamPasswordStolez/eisenkern/blob/main/src/engine.ts),
[src/freeze.ts](https://github.com/SteamPasswordStolez/eisenkern/blob/main/src/freeze.ts). 목록 쪽은 게임.
*참고한 자료:* [WebGPU 렌더 번들 잘 쓰기](https://toji.dev/webgpu-best-practices/render-bundles) (B. Jones). 목록은
[Optimized View Frustum Culling Algorithms for Bounding Boxes](https://www.cse.chalmers.se/~uffe/vfc_bbox.pdf) (U. Assarsson, T. Möller, 2000).

### 4. GPU 컬링과 간접 그리기

무엇이 화면에 들어오는지 고르고 조각마다 그리라고 시키는 일을 프로세서가 하면, 맵이 커질수록 오래 걸립니다.

그래서 컴퓨트 셰이더가 조각마다 화면 안인지 검사하고, 그 결과를 간접 그리기(무엇을 얼마나 그릴지 카드가 버퍼에서 읽는 그리기)의 인자에 바로 적습니다. 게임에서는 둘째
셰이더가 보이는 조각의 인덱스만 한 줄로 이어 붙입니다. 그러면 묶음 하나가 `drawIndexedIndirect` 한 번으로 끝나고, 깊이 패스와 색 패스가 같은 목록을
읽습니다. 공개 엔진은 어떤 `BatchedMesh`든 받아서 모양마다 간접 그리기 몇 번으로 그립니다.

**효과** (재의 섬, 1660 SUPER): 카드 4.60 → 3.76 ms, 프로세서의 그리기 4.77 → 4.36 ms. 카드에서 번 시간의 일부는 이런 목록
덕분에 쓸 수 있게 된 깊이 프리패스의 몫입니다([7번](#7-깊이-프리패스-총을-맨-먼저)).

**겪은 문제:** 첫 판은 multi-draw-indirect라는 기능에 기댔는데, 개발자용 옵션을 켠 브라우저에만 있는 기능입니다. 우리가 시험하던 브라우저에는 있었고
플레이어의 브라우저에는 없었습니다.

*엔진:* [src/gpuBatch.ts](https://github.com/SteamPasswordStolez/eisenkern/blob/main/src/gpuBatch.ts).
*참고한 자료:* [GPU-Driven Rendering Pipelines](https://advances.realtimerendering.com/s2015/index.html) (U. Haar, S. Aaltonen, SIGGRAPH 2015).
간접 인자는 버퍼 하나에 모으는 것이 좋습니다. 크롬이 버퍼마다 따로 검사하기 때문입니다([잰 값](https://toji.dev/webgpu-best-practices/indirect-draws),
[Dawn의 소스](https://github.com/google/dawn/blob/main/src/dawn/native/IndirectDrawValidationEncoder.cpp)).

### 5. 컴퓨트 셰이더에서 버킷 정렬로 앞뒤 순서 정하기

가까운 것을 먼저 그려야 뒤에 가려질 것을 칠하지 않습니다. 그런데 컴퓨트 셰이더가 만든 목록은 순서가 뒤죽박죽입니다.

한 묶음에서 잇달아 보이는 조각들을 한 줄로 셉니다. 256줄까지는 서로 하나하나 견주어 순위를 매깁니다. 워크그룹의 빠른 메모리 안에서 끝나는 일입니다. 그보다 많으면
깊이를 256칸으로 나눕니다. 칸마다 몇 개인지 세고, 앞에서부터 더해 자리를 정하고, 제자리에 놓은 뒤 같은 칸 안에서만 견줍니다. 기수 정렬의 한 바퀴와 같습니다.

**효과:** 한 묶음에 866줄까지 보이는 우한에서, 고르는 시간이 거리에서는 0.67 → 0.18 ms, 위에서 내려다볼 때는 1.20 → 0.32 ms가 됐습니다.
내려다볼 때 카드의 한 프레임은 5.88 → 5.00 ms입니다(1660 SUPER). 줄이 적은 맵은 전과 같습니다.

**겪은 문제:** 처음 만든 맵에서는 많아야 126줄이라 서로 다 견주어도 공짜로 보였습니다. 비용은 줄 수의 제곱으로 늘어납니다.

*게임 전용.* (공개 엔진은 화면에서의 크기로 대강 순서를 정합니다. [src/gpuBatch.ts](https://github.com/SteamPasswordStolez/eisenkern/blob/main/src/gpuBatch.ts).)
*참고한 자료:* [Designing Efficient Sorting Algorithms for Manycore GPUs](https://research.nvidia.com/publication/2009-05_designing-efficient-sorting-algorithms-manycore-gpus) (N. Satish, M. Harris, M. Garland, 2009),
[GPU Gems 3, 39장](https://developer.nvidia.com/gpugems/gpugems3/part-vi-gpu-computing/chapter-39-parallel-prefix-sum-scan-cuda).

### 6. 배칭: 버퍼도 그리기도 적게

브라우저는 패스가 건드리는 버퍼와 그리기를 하나하나 장부에 적습니다. 그 일을 카드에 명령을 넘기는 스레드 하나가 다 합니다.

맵을 여는 동안 올라가는 정점과 인덱스는 8 MB짜리 버퍼 몇 개를 나눠 쓰고, 그릴 때는 제 구간이 어디서 시작하는지만 알려 줍니다. 되풀이되는 것은 인스턴스로
그립니다. 건물 부품은 모양마다 한 번, 병사는 장비의 조각마다 한 번입니다. 모든 병사의 뼈는 텍스처 한 장에 한 사람이 한 줄씩 들어 있고, 몸이나 그림자가 보이는
사람의 것만 계산합니다.

**효과:** 월드 패스가 건드리는 버퍼가 637개에서 134개로 줄었습니다. 크롬의 GPU 프로세스가 우리 명령에 쓰는 시간(3.7 ms쯤)은 0.46 ±0.24 ms
줄었고, 다시 쟀을 때는 0.19 ±0.15 ms 줄었습니다(1660 Ti 노트북, Direct3D 12). 병사 쪽은 64대 64 교전에서 페이지의 한 프레임이
9.82 → 7.59 ms가 됐습니다(Xeon E5-2690 v4).

**겪은 문제:** `setVertexBuffer`에서 시작 위치를 빠뜨려도 오류가 나지 않습니다. 남의 삼각형이 그려질 뿐입니다.

*엔진:* [src/bufferBlocks.ts](https://github.com/SteamPasswordStolez/eisenkern/blob/main/src/bufferBlocks.ts). 병사 쪽은 게임.
*참고한 자료:* [Approaching Zero Driver Overhead in OpenGL](https://www.gdcvault.com/play/1020791/Approaching-Zero-Driver-Overhead-in) (C. Everitt, T. Foley, J. McDonald, G. Sellers, GDC 2014),
[GPU Gems 3, 2장: 움직이는 군중 그리기](https://developer.nvidia.com/gpugems/gpugems3/part-i-geometry/chapter-2-animated-crowd-rendering).

### 이 장의 작은 것들

* **소프트웨어 오클루전 컬링** (게임). 약한 카드에서는 프로세서가 집의 벽을 180줄짜리 작은 깊이 그림에 먼저 그리고(Rust, WebAssembly SIMD),
  그 뒤에 숨은 것을 뺍니다. 땅에서 본 세 장면에서 삼각형이 33~40 % 줄었고, 그중 둘은 UHD 630에서 29.7 → 27.8, 23.9 → 22.3 ms가
  됐습니다. 프로세서의 시간을 쓰는 일이라 좋은 카드와 휴대폰에서는 쓰지 않습니다. 참고한 자료는 [Killzone
  3](https://www.guerrilla-games.com/read/practical-occlusion-culling-in-killzone-3) (M.
  Valient, SIGGRAPH 2011)과 위의 *Culling the Battlefield*입니다.
* **캔버스의 알파 설정** (엔진,
  [src/openCanvas.ts](https://github.com/SteamPasswordStolez/eisenkern/blob/main/src/openCanvas.ts)).
  WebGPU 캔버스를 `opaque`로 열면 크롬이 프레임마다 알파를 1로 채우는 패스를 하나 더
  돌립니다([소스](https://chromium.googlesource.com/chromium/src/+/main/third_party/blink/renderer/platform/graphics/gpu/webgpu_texture_alpha_clearer.cc)).
  `premultiplied`로 열고 뒤에 검은 CSS 배경을 깔면 그림은 비트까지 같고, GPU 프로세스의 시간이 프레임마다 0.47 ±0.10 ms
  줄어듭니다(1660 Ti 노트북).
* **함께 쓰는 줄 알았던 유니폼 배열.** three.js는 재질을 처음 컴파일할 때 [벡터의 배열을
  복제합니다](https://github.com/mrdoob/three.js/blob/dev/src/renderers/shaders/UniformsUtils.js).
  타입 배열은 그대로 넘깁니다. 우리는 모든 재질이 배열 하나를 함께 쓰는 줄 알았는데, 한 맵에서는 재질 78개 가운데 61개의 안개가 꺼진 채 굳어 있었습니다.
  `Float32Array` 하나로 바꾸면 됩니다.

---

## 2. 그래픽 카드의 일 줄이기

맵과 병사를 그리는 월드 패스에서는 시간의 4분의 3쯤이 화소의 색을 계산하는 데 들어갑니다(1660 SUPER).

### 7. 깊이 프리패스, 총을 맨 먼저

애써 색을 계산한 화소를 더 가까운 물체가 덮어 버리면 그 계산은 버려집니다.

그래서 맵의 단단한 면을 먼저 깊이만 그립니다. 그다음 색을 칠할 때는 가려진 화소가 셰이더를 돌리기도 전에 깊이 검사에서 걸러집니다. 이 모든 것보다 먼저 그리는 것이
1인칭 총입니다. 깊이 범위의 맨 앞쪽에 눌러 넣어 두는데, 총은 화면의 11~16 %를 가립니다.

**효과:** 1660 Ti, 1600 x 900, 경기 중에 4.45 → 4.04 ms. UHD 630에서는 거리 장면이 34.6 ms인데 이것을 빼면 49.4
ms입니다. 총을 맨 먼저 그리면 월드 패스가 0.11 ms 더 줄어듭니다(1660 SUPER).

**겪은 문제:** 흉내 낸 휴대폰에서는 화소 15만 개를 아끼려고 정점 98만 개를 더 계산했습니다. 휴대폰의 카드는 가려진 화소를 스스로 걸러 내므로 거기서는
껐습니다. 또 흔들리는 총 옆에서 폭 10~25화소의 띠가 반짝였습니다. 총에 가려져 있던 자리에는 안티앨리어싱이 쓸 지난 프레임의 기록이 없었던 것입니다. 지금은 총
뒤에서도 기록을 이어 갑니다([36번](#36-guss-1-한-번의-패스로-업스케일링)).

*게임 전용.* *참고한 자료:* [DOOM(2016) 그래픽 분석](https://www.adriancourreges.com/blog/2016/09/09/doom-2016-graphics-study/) (A. Courrèges),
[To Early-Z, or Not To Early-Z](https://therealmjp.github.io/posts/to-earlyz-or-not-to-earlyz) (M. Pettineo).

### 8. 절반 크기로 그려 깊이를 보고 되얹기

구석의 그늘(AO), 반사, 연막처럼 부드러운 것은 모든 화소를 계산할 필요가 없습니다. 하지만 작은 그림을 그냥 늘려 얹으면 물체의 가장자리 밖으로 번집니다.

이런 패스는 가로와 세로를 절반으로 줄여 계산합니다. 연막을 예로 들면, 원래 크기의 화소가 둘레의 작은 화소 넷을 읽습니다. 보통의 필터처럼 가까운 것에 무게를 더
두되, 그 무게를 "0.1 + 깊이의 차이(미터)"로 나눕니다. 그러면 자기와 비슷한 거리에 있는 이웃만 남습니다.

**효과:** 연막 속에서 화면을 여러 번 덮던 카드를 절반 크기의 부피로 바꾸자 8.28 → 4.91 ms가 됐습니다(1660 SUPER). AO는 노멀과 깊이를 절반
크기로 한 번만 구해 두고 쓰자 11~15 ms에서 5 ms쯤으로 줄었습니다(UHD 630, *높음* 화질).

**겪은 문제:** 웅덩이마다 흰 테가 둘렸습니다. 작은 화소 하나가 반은 거울, 반은 땅이었기 때문입니다. 지금은 작은 화소가 큰 화소 넷 가운데 어느 것이 거울인지
적어 두고, 거울인 화소만 반사를 받습니다.

*게임 전용.* *더 읽을거리:* [GPU Gems 3, 23장: 빠른 화면 밖 파티클](https://developer.nvidia.com/gpugems/gpugems3/part-iv-image-effects/chapter-23-high-speed-screen-particles).

### 9. 화면의 네모와 타일만 그리기

화면 전체를 도는 패스는 효과가 있을 리 없는 화소에도 비용을 치릅니다.

그래서 물, 연막, 뜨거운 공기, 총의 가장자리는 프로세서가 경계 상자를 화면에 비춰 보고 그 네모 안에서만 그립니다. 반사는 먼저 작은 그림에 어느 4 x 4 화소
묶음에 비치는 것이 있는지 적습니다. 그다음 세 패스는 비치는 것이 든 16 x 16 타일만 그립니다.

**효과** (1660 SUPER): 물을 그리려고 화면을 복사하는 일이 열두 장면 평균 0.137 → 0.049 ms, 연막 하나가 0.301 → 0.230 ms가
됐습니다.

**겪은 문제:** 총의 네모를 재던 뼈가 사실은 애니메이션이 더는 움직이지 않는 뼈였습니다. 소총에서는 네모가 화면 전체가 되어 아낀 것이 없었고, 권총에서는 네모가
너무 작아 팔이 새까맣게 나왔습니다. 이런 네모는 한 번쯤 화면에 그려 놓고 눈으로 보아야 합니다.

*게임 전용.* GUSS에는 무기를 제 네모 안에 따로 그리는 `Overlay`가 있습니다([src/guss.ts](https://github.com/SteamPasswordStolez/guss/blob/main/src/guss.ts)).
*참고한 자료:* [AMD의 확률적 화면 공간 반사](https://gpuopen.com/manuals/fidelityfx_sdk/techniques/stochastic-screen-space-reflections/) (타일 분류).

### 10. 텍스처 읽기를 한꺼번에 시키기

텍셀 하나를 읽고, 그 값을 쓰고, 그제야 다음 것을 읽는 반복문은 카드를 매번 기다리게 합니다.

읽을 자리를 미리 알 수 있으면 모두 먼저 읽으라고 시키고 계산은 나중에 합니다. 더하는 순서는 그대로 두어 그림이 바뀌지 않게 합니다.

**효과** (1660 SUPER): AO의 지난 프레임을 다듬는 패스가 0.123 → 0.072 ms, 공기 속 빛을 흐리는 패스가 0.061 → 0.030 ms가
됐습니다. 화소 8,160개가 80번씩 읽는 시험에서는 0.075 → 0.024 ms였습니다.

**겪은 문제:** 많이 묶는다고 더 좋지는 않았습니다. 여덟 개쯤까지는 이득이었고, AO 탐색의 24개를 한꺼번에 읽으면 오히려 0.025 ms 늘었습니다. 또 `if`
안에 그냥 쓴 `texture()`는 컴파일러가 밖으로 꺼내 모든 화소에서 실행할 수 있습니다. 거기서는 `textureLod`나 `textureGrad`를 씁니다.

*게임 전용.* *더 읽을거리:* [Advanced API Performance: Shaders](https://developer.nvidia.com/blog/advanced-api-performance-shaders) (NVIDIA).

### 11. 곱셈과 덧셈 묶기(fma), 나눗셈을 곱셈으로

윈도우의 크롬과 엣지는 WebGPU 셰이더를 엄격한 규칙으로 컴파일합니다. `a * b + c`는 두 단계로, `x / 14`는 나눗셈으로 남습니다. WebGL의 셰이더는
그렇지 않습니다.

그래서 naga가 쓴 글을 한 번 더 고쳐 씁니다. 곱하고 더하는 것은 `fma`로 묶고, 상수로 나누는 것은 곱셈으로, 상수 사이의 `smoothstep`은 다항식으로
바꿉니다. 정점 셰이더는 건드리지 않습니다. 서로 다른 두 프로그램이 점 하나를 정확히 같은 자리에 놓아야 하기 때문입니다. 정수로 이어지는 계산도 그대로 둡니다.

**효과:** UHD 630, 세 장면 평균 28.2 → 26.6 ms. 1660 Ti, 거리 장면은 고치기 전 두 번 재서 4.33과 4.46, 고친 뒤 4.06
ms입니다.

**겪은 문제:** UHD 630에서는 `fma`만으로 얻은 것이 없었습니다. 이 칩이 손해를 보는 곳은 나눗셈입니다. `vec4`를 14로 나누면 151피코초,
1/14을 곱하면 22피코초입니다. 그림이 달라지지 않는지는 화소 셰이더 650개를 자바스크립트로 돌려 확인했고, 가장 큰 상대 오차가 3e-5였습니다.

*엔진:* [src/loosen.ts](https://github.com/SteamPasswordStolez/eisenkern/blob/main/src/loosen.ts).
*더 읽을거리:* [WebGPU의 새 기능, 크롬 131](https://developer.chrome.com/blog/new-in-webgpu-131) (`strictMath`).

### 12. 화소로 잰 오차로 고르는 LOD

멀리 있는 모델의 삼각형 수만 개는 보이지도 않으면서 시간을 씁니다. 그렇다고 거리만 보고 모델을 바꾸면 조준경으로 볼 때 티가 납니다.

그래서 단순한 모델마다 표면이 원래 모델에서 몇 미터나 벗어나는지 미리 재 둡니다. 게임에서는 그 길이를 배율까지 넣은 실제 투영으로 화소 수로 바꿉니다. 0.40화소보다
작으면 단순한 모델로 바꾸고, 0.48화소를 넘으면 되돌립니다.

**효과:** 거리 하나에 세워 둔 차 44대가 삼각형 105만 개로, 맵 전체보다 많았습니다. 먼 모델을 새로 만들자(40,000개에서 9,217, 4,737,
2,422, 1,406개로) UHD 630이 51.7 → 47.9 ms가 됐습니다.

**겪은 문제:** 윤곽만 보고 합격시킨 트럭은 창문 무늬가 문까지 흘러내려 있었습니다. 지금은 그림도 함께 비교합니다. 그리고 1660 Ti에서는 세워 둔 차를 모두
없애도 0.04~0.07 ms뿐입니다. 삼각형이 문제가 되는 쪽은 약한 카드입니다.

*게임 전용.* *참고한 자료:* [Surface Simplification Using Quadric Error Metrics](https://www.cs.cmu.edu/~garland/Papers/quadrics.pdf) (M. Garland, P. Heckbert, 1997),
[New Quadric Metric for Simplifying Meshes with Appearance Attributes](https://hhoppe.com/newqem.pdf) (H. Hoppe, 1999).
*도구:* [meshoptimizer](https://github.com/zeux/meshoptimizer).

### 13. 그래픽 카드에서 만드는 블록 압축 텍스처

압축하지 않은 텍스처는 휴대폰과 내장 그래픽의 메모리를 가득 채웁니다. 그렇다고 카드용으로 압축한 파일을 보내면 내려받을 양이 몇 배로 늘어납니다.

그래서 파일은 그대로 WebP와 JPEG로 보냅니다. 텍스처를 올린 뒤 프래그먼트 셰이더가 4 x 4 블록마다 화소 하나를 그립니다. 블록의 색들이 놓인 직선을 찾아 두
끝과 그 사이 16단계를 적고, 두 끝은 최소제곱법으로 두 번 다듬습니다. 이 16바이트를 버퍼를 거쳐 BC7 텍스처(휴대폰과 애플 칩에서는 ASTC)로 옮긴 다음 원본을
버립니다.

**효과:** 한 맵의 텍스처가 *중간*에서 656 → 173 MB, *낮음*에서 373 → 96 MB가 됐습니다. 시험한 그림 네 장의 색은 원본에 견주어 PSNR
46~53 dB입니다. UHD 630의 프레임 시간은 오차 안에서 그대로입니다. 빨라지지는 않고 메모리가 줄어드는 기법입니다.

**겪은 문제:** 페이지가 그림 96장에 쓴 0.68초 가운데 0.6초가 WebGL에 픽셀 저장 설정을 되묻는 일이었습니다. 직접 설정한 것은 기억해 두고 묻지 않는
편이 낫습니다.

*게임 전용.* *참고한 자료:* [Real-Time DXT Compression](https://www.quaddicted.com/webarchive/mrelusive.com_20170131/publications/papers/Real-Time-Dxt-Compression.pdf) (J.M.P. van Waveren, 2006).
*형식:* [BC7](https://learn.microsoft.com/en-us/windows/win32/direct3d11/bc7-format),
[Khronos Data Format Specification](https://registry.khronos.org/DataFormat/specs/1.3/dataformat.1.3.html).

### 14. 한 번만 계산하기: 톤 커브 표와 담아 둔 하늘

답이 숫자 세 개로 정해지는데도 화소마다 같은 긴 식을 계산하는 곳이 있습니다.

톤 커브(AgX), 맵의 색 보정, 화면의 sRGB 곡선을 64 x 48 x 44짜리 3D 텍스처 하나에 담았습니다. 밝기와 두 가지 색의 비율로 찾습니다. 후처리가 없는
화질에서는 하늘도 화면에 나갈 모습 그대로 담아 두고, 3초에 한 바퀴씩 조금씩 새로 그립니다.

**효과** (UHD 630): 화면 전체를 한 겹 칠할 때 식으로 계산하면 2.7 ms, 표로 읽으면 1.0 ms입니다. 담아 둔 하늘은 0.6~1.2 ms를 아낍니다.

**겪은 문제:** 짙은 파랑 옆의 빨강이 255단계 가운데 3~4단계 어둡게 나왔습니다. 카드는 표의 두 칸 사이를 곧은 선으로 읽는데, 실제 곡선은 그 위로 휘어 있기
때문입니다. 칸마다 둘째 차분의 12분의 1만큼 값을 옮겨 두자 맞아떨어졌습니다.

*게임 전용.* *참고한 자료:* [Beyond Interpolation: Optimal Reconstruction by Quasi-Interpolation](https://lcondat.github.io/publis/condat_icip05_quasiint.pdf) (L. Condat, T. Blu, M. Unser, 2005).
*더 읽을거리:* [GPU Gems 2, 24장: 색 변환을 표로 빠르게](https://developer.nvidia.com/gpugems/gpugems2/part-iii-high-quality-rendering/chapter-24-using-lookup-tables-accelerate-color).

### 이 장의 작은 것들

* **노멀, 거칠기, 그늘을 텍스처 한 장에** (게임). 노멀은 x와 y를 1 + z로 나눈 값, 곧 기운 각도 절반의 탄젠트로 담습니다. x와 y를 그대로 담으면
  여러 텍셀을 섞을 때 스캔한 땅의 기울기가 10 % 얕아졌고, 이렇게 담으면 2 % 안입니다. 읽기가 한 번 줄고 메모리는 절반이며, 0.09~0.19 ms를
  아꼈습니다(1660 SUPER).
* **잘못된 화소 하나** (게임). 숫자가 아닌 값(NaN)은 블룸이 쓰는 작은 그림들을 타고 번집니다. 화소 일곱 개가 14만 7천 개를 검게 만들었습니다. 지금은
  화면을 줄여 읽는 패스마다 `min(max(vec3(0.0), c), limit)`로 읽고, 이 비용은 잴 수 없을 만큼 작습니다. 번지지 않게 막을 뿐이므로,
  패스마다 NaN을 세어 원인을 찾는 도구도 둡니다. [유니티의
  설명](https://docs.unity3d.com/Packages/com.unity.render-pipelines.high-definition@17.0/manual/Post-Processing-Propagating-NaNs.html)도
  같은 이야기를 합니다.
* **분기 없이 고르기** (게임). naga는 `a ? b : c`를 모두 `if`로 바꿉니다. 조건이 불리언인 `mix(c, b, 조건)`은 WGSL의
  `select`가 됩니다. AO 탐색에서 0.02 ms를 아꼈고 월드 패스에서는 차이가 없었습니다(1660 SUPER).
* **빛을 꼭짓점에서** (게임). 풀잎은 폭이 1~3화소인데 카드는 화소를 네 개씩 묶어 계산합니다. 빛을 꼭짓점에서 계산하게 했더니, 삼각형이 두세 배인 식물을
  심고도 한 프레임이 4.39에서 4.44 ms로만 늘었습니다(여섯 장면 평균, 1660 SUPER).

---

## 3. 빛

### 15. 미리 구워 둔 간접광 (라이트 프로브)

벽과 땅에 튕겨 들어온 빛이 있어야 그늘이 진짜처럼 보입니다. 하지만 게임을 하는 동안 계산하기에는 너무 비쌉니다.

그래서 격자의 점마다 광선 512개를 쏘아 네 번 튕길 때까지 따라가는 패스 트레이서로 미리 계산합니다. 점 하나에는 수 12개를 남깁니다. 색마다 평균과 세 방향의
기울기(1차 구면 조화)라서 노멀 맵에도 반응합니다. 야외의 점은 2~5 m 간격으로 땅을 따라 14층을 이루고, 집마다 1 m짜리 격자가 따로 있습니다. 2D 지도가
화소마다 어느 격자를 읽을지 알려 주기 때문에 벽 너머의 빛이 새지 않습니다.

**효과:** 읽는 데 0.22~0.34 ms가 듭니다(1660 SUPER). 대신 1660 Ti에서 1.3 ms를 쓰던 [20번](#20-화면-공간-간접광-ssgi)의
패스를 껐습니다.

**겪은 문제:** 방에 구름 같은 얼룩이 생겼습니다. 광선 512개 가운데 작고 밝은 창에 닿는 것은 몇 개뿐이라, 바로 옆의 점끼리 밝기가 두 스톱(네 배)까지
벌어졌습니다. 지금은 서로 보이는 점끼리 빛을 조금씩 주고받기를 열두 번 되풀이합니다.

*게임 전용.* *참고한 자료:* [Real-Time Samurai Cinema](https://advances.realtimerendering.com/s2021/index.html) (J. Patry, SIGGRAPH 2021),
얼룩은 [Scale-Space and Edge Detection Using Anisotropic Diffusion](https://authors.library.caltech.edu/6498) (P. Perona, J. Malik, 1990).

### 16. 하늘을 수 아홉 개로 (구면 조화)

하늘 전체에서 오는 빛을 구하려면 화소마다 환경 맵을 두 번 읽어야 하고, 약한 카드에는 이것이 부담입니다.

퍼지는 빛은 방향에 따라 아주 천천히 바뀌므로 색마다 수 아홉 개면 나타낼 수 있습니다. 흐릿하게 뭉갠 하늘 그림에 한 번 맞춰 두고 화소는 그 식만 계산합니다. 거친
표면의 반사도 같은 수로 구하고, 매끈한 표면만 진짜 그림을 읽습니다.

**효과:** UHD 630에서는 42 ms짜리 프레임 가운데 몇 ms가 이 두 번의 읽기였습니다.

**겪은 문제:** 모든 하늘에 맞지는 않습니다. 낮, 사막, 열대의 하늘은 오차가 1.5~2.7 %인데, 지평선에 밝은 띠가 있는 겨울 하늘은 6 %였습니다. 그래서
하늘마다 오차를 재고 3 %를 넘으면 원래대로 읽습니다.

*게임 전용.* *더 읽을거리:* [An Efficient Representation for Irradiance Environment Maps](https://cseweb.ucsd.edu/~ravir/papers/envmap/index.html) (R. Ramamoorthi, P. Hanrahan, 2001).

### 17. 간직하는 그림자 맵, 조각조각 새로 그리기

카메라 둘레의 풍경을 그림자 맵에 한꺼번에 그리면, 맵의 내용은 거의 그대로인데도 그 프레임만 오래 걸립니다.

그래서 멈춰 있는 것과 움직이는 것의 맵을 나눴습니다. 카메라 둘레 120 m를 담은 멈춘 맵(텍셀 하나가 3.9 cm)은 21 m를 걸을 때마다 한 번만 새로 그립니다.
그것도 여벌의 맵에 한 프레임에 16분의 1씩 그려 두었다가 다 되면 바꿔 끼웁니다. 움직이는 것은 작은 맵에 따로 그리고, 무언가 그려진 칸에서만 읽습니다.

**효과:** 달리는 동안 앞뒤 프레임보다 0.6 ms 넘게 튀는 프레임이 15번에서 0번이 됐고, 가장 느린 프레임은 4.75 → 4.45 ms가 됐습니다. 평균은
그대로입니다(1660 SUPER).

**겪은 문제:** 조각을 그리려고 빛의 카메라를 좁히자 물체들이 더 자세한 모델을 골랐고, 맵 전체를 그릴 때는 없던 홈통의 그림자가 나타났습니다. 조각만 그릴 때도
카메라는 원래의 너비를 알려 줘야 합니다.

*게임 전용.* *참고한 자료:* [Shadows Optimizations in Cyberpunk 2077](https://history.siggraph.org/wp-content/uploads/2022/06/2021-Talks-Dybisz_Shadows-Optimizations-in-Cyberpunk-2077.pdf) (B. Dybisz, M. Witanowski, SIGGRAPH 2021).

### 18. 닿은 곳은 또렷하고 멀수록 번지는 그림자

진짜 그림자는 물체에 닿은 곳에서 또렷하고 멀어질수록 번집니다. 그냥 걸러 낸 그림자 맵은 어디나 똑같이 흐립니다.

해의 지름이 0.5도쯤이라, 그림자를 드리운 것에서 1 m 멀어질 때마다 가장자리가 9 mm씩 번집니다(옅은 안개를 셈에 넣어 1.6배로 봅니다). 그 거리는 그림자 맵을
8 x 8 텍셀마다 가장 가까운 깊이로 줄여 둔 요약에서 읽습니다. 그리고 텍셀의 크기가 번진 너비만 한 맵을 골라 읽습니다. 3 m까지는 1.2 cm, 12 m까지는
3.9 cm, 그 너머는 가장 넓은 맵입니다. 어느 맵이든 아홉 번만 읽고 잡음이 없습니다.

**효과:** 0.08 ms로 이 모습을 얻었습니다(네 장면 평균, 1660 SUPER). 처음에 쓰기로 한 몫의 두 배이기는 합니다.

**겪은 문제:** 두 맵을 서로 다른 LOD로 그렸더니 그림자가 네모나게 잘려 나왔습니다. 한 화소가 읽을 수 있는 맵에는 모두 같은 모양이 들어 있어야 합니다.

*게임 전용.* *참고한 자료:* [언리얼의 버추얼 섀도 맵](https://dev.epicgames.com/documentation/en-us/unreal-engine/virtual-shadow-maps-in-unreal-engine) (클립맵, 간직하는 페이지, 해의 각도).

### 19. 칸으로 나눠 세는 앰비언트 오클루전 (비트마스크 AO)

차와 상자가 땅에서 떠 보였습니다. 그 밑의 땅이 충분히 어둡지 않았기 때문입니다.

절반 크기에서 화소 위의 반구를 세 갈래로 자르고, 갈래마다 표본을 여덟 개 읽습니다. 갈래 하나는 31칸이고 칸마다 1비트입니다. 표본은 제 앞면부터 어림한 두께만큼
뒤까지의 칸만 막습니다. 그래서 난간은 제 폭만큼만 가리고, 찾는 거리를 1.3 m에서 3.5 m로 늘릴 수 있었습니다. 이렇게 구한 그늘은 하늘에서 온 빛에만 곱하고
햇빛에는 곱하지 않습니다.

**효과:** 차 밑으로 0.6 m 들어간 땅에 남는 하늘빛은 참값(상자에 광선을 쏘아 구한 값)이 0.05인데, 전에는 0.84였고 지금은 0.17입니다. 비용은
0.094 ms였고, 같은 탐색을 다시 써서 0.084 ms를 돌려받았습니다(1660 SUPER).

**겪은 문제:** 모든 것의 두께를 똑같이 잡았더니 벽 앞에 선 사람에게 검은 테두리가 지고, 그늘진 풀밭이 19 % 어두워졌습니다.

*게임 전용.* *참고한 자료:* [Screen Space Indirect Lighting with Visibility Bitmask](https://arxiv.org/abs/2301.11376) (O. Therrien, Y. Levesque, G. Gilet, 2023),
[Practical Realtime Strategies for Accurate Indirect Occlusion](https://research.activision.com/publications/archives/atvi-tr-16-01practical-realtime-strategies-for-accurate-indirect-occlusion) (J. Jimenez 외, 2016).

### 20. 화면 공간 간접광 (SSGI)

구워 둔 빛이 없는 맵에서는 햇빛을 받은 벽이 바로 옆 그늘에 아무 영향도 주지 못했습니다.

그래서 그늘을 찾는 탐색을 더 멀리까지 보내고, 무언가에 가려진 하늘의 조각마다 거기 보이는 색을 가져옵니다. 튕긴 빛은 그 표면이 원래 받던 빛에 대한 비율로 적어
두었다가 화면에 곱합니다. 그러면 표면마다 제 색으로 밝아집니다.

**효과:** 광선을 따로 쏘던 읽기 42번과 AO의 읽기 24번을, 읽기 42번짜리 탐색 하나가 대신합니다. *매우 높음*에서 1660 Ti로 1.16 ms였고, 한
줄에 놓인 깊이 14개를 한꺼번에 읽게 하자 1.09 ms가 됐습니다. 빛을 구워 둔 맵에서는 끕니다.

**겪은 문제:** 처음에는 모든 표면이 중간 회색인 것처럼 빛을 더했습니다. 타이어와 열린 창, 차 밑의 땅이 환하게 빛났습니다.

*게임 전용.* *더 읽을거리:* 19번의 두 글. 둘 다 간접광까지 다룹니다.

### 21. 공기 속의 빛, 정찰 광선과 그림자 요약

빛줄기를 보여 주려면 화소마다 시선을 따라가며 공기의 어디에 해가 드는지 물어야 합니다.

절반 크기에서 해의 그림자 맵 속을 표본 32개까지로 걷습니다. 그 전에 8 x 8 화소마다 정찰 광선을 하나씩 보냅니다. 둘레의 정찰 넷이 온통 햇빛이거나 온통 그늘이면
답은 이미 나온 것입니다. 나머지는 그림자 맵의 요약(8 x 8 텍셀마다 가장 가까운 깊이와 가장 먼 깊이)에 먼저 묻고, 그늘의 가장자리에서만 맵을 직접 읽습니다.

**효과** (1660 SUPER): 정찰을 넣어 열 장면 평균 0.366 → 0.302 ms. 요약을 넣어 언덕 비탈 0.75 → 0.25, 광장 0.34 →
0.16 ms.

**겪은 문제:** 방 안에는 온통 밝거나 온통 어두운 광선이 적어서 정찰이 아낀 것보다 더 썼습니다. 정찰을 보내면 0.246 ms, 안 보내면 0.199 ms였습니다.
그래서 실내에서는 보내지 않습니다.

*게임 전용.* *더 읽을거리:* [Real-Time Volumetric Shadows using 1D Min-Max Mipmaps](https://groups.csail.mit.edu/graphics/mmvs/) (J. Chen 외, 2011),
해 둘레의 빛줄기는 [GPU Gems 3, 13장](https://developer.nvidia.com/gpugems/gpugems3/part-ii-light-and-shadows/chapter-13-volumetric-light-scattering-post-process).

### 이 장의 작은 것들

* **방은 벽에서 끝나게** (게임). 넓은 맵에서는 15번의 2D 지도가 한 칸에 2 m라서, 벽에 걸친 칸이 방의 어둠을 길거리에 옮겼습니다. 지금은 칸마다 벽까지의
  거리를 적어 두고 화소가 그 사이를 이어 읽습니다. 우한에서 집에 바싹 붙은 땅 가운데 방처럼 어둡게 나오던 곳이 10.5 %에서 1.4 %로 줄었습니다. [거리장
  글꼴](https://cdn.akamai.steamstatic.com/apps/valve/2007/SIGGRAPH2007_AlphaTestedMagnification.pdf)
  (C. Green, SIGGRAPH 2007)과 같은 생각입니다.
* **방의 전등** (게임). 화면에서 가장 중요한 전등 세 개는 구워 둔 빛에서 빼고 진짜로 비춥니다. 전등마다 한 번만 그리는 그림자 맵이 있습니다. 방에서 0.2
  ms쯤 듭니다(1660 SUPER).
* **지도로 아는 밑그늘** (게임). 19번이 없는 화질은 위에서 내려다본 맵 그림 한 장을 읽습니다. 로딩 중에 충돌 상자로 만든 것이고, 땅 가까이에서 하늘이
  얼마나 가려지는지 적혀 있습니다. 읽기는 한 번입니다. 어쌔신 크리드 3의 "World Ambient Occlusion"을 따랐습니다. 방법은 [B. Wronski의
  발표 자료](https://bartwronski.com/2014/05/09/digital-dragons-2014-slides/)에 있습니다.
* **그림자를 만드는 섬광** (게임). 폭발 가까이 있는 화소는 완성된 화면의 깊이를 따라 폭발 쪽으로 걸어가 봅니다. 포탄이 11 m 앞에서 터지는 동안
  0.4~0.5 ms, 그 밖에는 0입니다(1660 SUPER). [Bend Studio의 화면 공간
  그림자](https://www.bendstudio.com/blog/inside-bend-screen-space-shadows/)를 따랐습니다.

---

## 4. 표면

### 22. 땅의 요철 (패럴랙스 오클루전 매핑)

돌길과 바퀴 자국을 평평한 그림으로 그리면 바닥에 칠해 놓은 것처럼 보입니다. 진짜 메시로 만들려면 1 cm마다 꼭짓점이 필요합니다.

그래서 13 m 안의 화소는 시선을 따라 표면 속으로 몇 센티미터 들어가 봅니다. 많아야 여섯 걸음 안에 그림과 함께 담아 둔 높이와 만나고, 그 자리의 색을 씁니다.
높이는 스캔의 노멀 맵을 적분해서 얻었습니다. 깊이 5.5~8.5 cm의 바퀴 자국은 그림이 아니라 식입니다. 가장 높은 곳이 원래 바닥과 같은 높이라서 발과 총알의
판정은 바꿀 것이 없습니다.

**효과:** 돌길이 화면을 가득 채울 때 월드 패스가 평평한 그림은 1.64 ms, 요철은 2.08 ms, 촘촘한 메시는 2.60 ms였습니다(1660 SUPER).
다듬은 뒤에는 요철의 비용이 0.09 ms로 줄었습니다.

**겪은 문제:** 엎드려서 보면 돌이 빠진 자리의 가파른 옆면에 빗살 같은 줄이 섰습니다. 이웃한 화소끼리 4 mm씩 다른 곳에서 멈췄기 때문입니다. 걸음을 늘리는 대신
비탈을 완만하게 만들자 사라졌습니다.

*게임 전용.* *더 읽을거리:* [GPU Gems 3, 18장: Relaxed Cone Stepping for Relief Mapping](https://developer.nvidia.com/gpugems/gpugems3/part-iii-rendering/chapter-18-relaxed-cone-stepping-relief-mapping).

### 23. 단계가 있는 젖은 땅

비 온 뒤의 거리는 그냥 어두워진 거리가 아닙니다.

물은 맵의 땅이 낮은 곳에 고입니다. 거기서 바깥으로 가며 웅덩이, 손바닥 너비로 번들거리는 땅, 짙게 젖은 땅, 얼룩덜룩 마르는 땅이 이어집니다. 구멍이 많은 돌은 마른
색의 35 %까지 어두워지고 제 색이 더 깊어집니다. 얇은 물막은 위를 보는 면에서만 빛납니다. 그래서 자갈의 머리는 반짝이고 옆은 어둡기만 합니다.

**효과:** 웅덩이와 젖은 테두리만 있던 첫 판은 마을에서 0.04~0.05 ms가 들었습니다(1660 SUPER).

**겪은 문제:** 물막을 처음에는 거칠기를 0.3으로 낮춰서 만들었습니다. 그러자 젖은 거리의 모든 화소가 하늘 그림을 읽고 반사 광선까지 쏘아 0.25~0.32 ms가
들었습니다. 지금은 하늘의 두 가지 색으로 그 자리에서 섞어 얹습니다.

*게임 전용.* *참고한 자료:* [Water drop 3b: Physically based wet surfaces](https://seblagarde.wordpress.com/2013/04/14/water-drop-3b-physically-based-wet-surfaces/) (S. Lagarde, 2013).

### 24. 화면 공간 반사 (SSR)

웅덩이와 유리창과 쇠에는 둘레의 풍경이 비쳐야 합니다.

절반 크기에서 거울 방향 둘레로 광선을 하나 고릅니다. 표면이 거칠수록 넓게 흩어집니다. 깊이 버퍼를 따라 많아야 40걸음을 걷고, 부딪힌 자리는 한 번 더 좁혀
찾습니다. 결과는 여러 프레임에 걸쳐 모읍니다. 모든 재질이 제 거칠기를 화면의 알파에 적어 두므로 거친 화소는 광선을 쏘지 않습니다. 거울 같은 표면에서는 광선이 찾은
색이 재질이 이미 그려 둔 하늘을 대신합니다.

**효과:** 모습이 좋아졌습니다. 그리고 서로 상관없는 읽기를 한꺼번에 시키자 거리 장면에서 0.33 → 0.27 ms가 됐습니다(1660 SUPER).

**겪은 문제:** 처음에는 반사를 그 위에 더했습니다. 밝은 하늘 아래 웅덩이에 비친 어두운 집이 옆의 하늘보다 더 밝은 희뿌연 유령이 됐습니다.

*게임 전용.* *참고한 자료:* [AMD의 확률적 화면 공간 반사](https://gpuopen.com/manuals/fidelityfx_sdk/techniques/stochastic-screen-space-reflections/).
*더 읽을거리:* [Stochastic Screen-Space Reflections](https://advances.realtimerendering.com/s2015/index.html) (T. Stachowiak, SIGGRAPH 2015).

### 25. 속이 비치는 물

강은 창문이면서 거울입니다.

물은 단단한 것을 모두 그린 뒤에 그립니다. 그때까지의 화면과 깊이를 복사해 두고, 물의 화소는 물결의 기울기만큼 조금 비켜난 자리를 읽습니다. 그 자리에 물보다 앞에
있는 것이 있으면 비키지 않고 똑바로 읽습니다. 빛은 물속을 지나는 거리만큼 줄어드는데 빨강이 먼저, 그다음 초록이 사라집니다. 반사는 프레넬에 따라 섞습니다. 똑바로
내려다볼 때 2 %입니다. 물결과 거품의 무늬는 반 박자 어긋난 두 겹이 물살을 따라 흐르게 해서, 늘어난 모습이 보이지 않습니다.

**효과:** 물이 있을 수 있는 네모만 복사하자 열두 장면 평균 0.137 → 0.049 ms가 됐습니다(1660 SUPER).

**겪은 문제:** 그 전까지는 강이 있는 맵이면 물이 보이지 않을 때도 화면 전체를 복사하고 있었습니다.

*게임 전용.* *참고한 자료:* [Water Flow in Portal 2](https://alex.vlachos.com/graphics/Vlachos-SIGGRAPH10-WaterFlow.pdf) (A. Vlachos, SIGGRAPH 2010).

### 26. 잎과 풀

나무 한 그루는 구멍이 숭숭 뚫린 카드 수백 장이고, 잎은 빛을 통과시킵니다.

잎은 알파로 오려 깊이부터 그립니다. 색은 깊이가 똑같은 화소에만 칠하고 다시 오리지 않습니다. 해와 하늘 쪽으로 잎이 몇 겹 있는지는 미리 세어 둡니다. 0.55 m
칸에 잎을 세어 넣고, 꼭짓점마다 31방향을 살펴 그 결과를 꼭짓점 색에 담으면 셰이더는 지수 함수 한 번으로 끝납니다. 풀잎은 얇은 판으로 봅니다. 흩어지는 빛이 S라면
S(1 - g) / 2가 되돌아오고 S(1 + g) / 2가 뒤로 빠져나갑니다.

**효과:** 잎의 깊이를 먼저 그려 장면마다 0.6~6.2 ms, 평균 2.8 ms를 아꼈습니다(UHD 630, *높음* 화질).

**겪은 문제:** 숲이 두 번 어두워졌습니다. 구워 둔 빛에는 나무의 수관이 이미 빛을 가리는 것으로 들어 있었기 때문입니다. 지금은 구운 빛을 9 m가 아니라 22 m
위에서 읽습니다.

*게임 전용.* *참고한 자료:* [OpenPBR](https://academysoftwarefoundation.github.io/OpenPBR/) (얇은 판의 산란),
[To Early-Z, or Not To Early-Z](https://therealmjp.github.io/posts/to-earlyz-or-not-to-earlyz).

### 27. 병사의 천과 피부와 쇠

모든 것이 똑같이 거친 재질 하나여서 사람이 찰흙으로 빚은 것처럼 보였습니다.

그늘과 거칠기를 담은 텍스처의 남는 칸에, 빛이 살 속으로 얼마나 퍼지는지 또는 그 자리가 얼마나 쇠인지를 적습니다. 천에는 거친 면에 맞는 확산 반사와, 스치는 빛을
받아 밝아지는 얇은 솜털을 넣습니다. 피부는 그늘의 경계가 부드럽고 붉으며, 많이 굽은 곳일수록 더 그렇습니다. 주름은 낮게 드는 빛을 스스로 가립니다. 그늘에서는 구운
빛이 가장 많이 오는 쪽을 창문만 한 등불처럼 다룹니다.

**효과:** 5~11 m 앞의 병사 24명에 0.04 ms가 더 들었습니다(3.64 → 3.68 ms, 1660 SUPER, ±0.02).

**겪은 문제:** 처음에는 0.11 ms였습니다. 반들거리는 화소마다 반사 광선을 쏘고 하늘을 두 번씩 읽었습니다. 철모에는 구운 빛만으로 충분했습니다.

*게임 전용.* *참고한 자료:* [EON: A practical energy-preserving rough diffuse BRDF](https://arxiv.org/abs/2410.18026) (J. Portsmouth, P. Kutz, S. Hill, 2025),
[Samurai Shading in Ghost of Tsushima](https://blog.selfshadow.com/publications/s2020-shading-course/patry/slides/index.html) (J. Patry, SIGGRAPH 2020),
[The Technical Art of Uncharted 4](https://advances.realtimerendering.com/other/2016/naughty_dog/index.html) (W. Brinck, A. Maximov, SIGGRAPH 2016).

### 28. 손과 총: 몸에 꼭 맞춘 셰이더

1인칭 총은 게임에서 가장 세밀한 재질로 화면의 큰 부분을 채웁니다.

이 장면에는 늘 같은 빛 다섯 개가 있고, 안개도 그림자 맵도 없고, 카메라도 돌지 않습니다. 그래서 셰이더에 꼭 그만큼만 남겼습니다. 방향광 셋은 함께 계산합니다.
N·H와 V·H는 하프 벡터를 만들지 않고 N·L, N·V, L·V에서 바로 얻고, 제곱근 하나를 셋이 나눠 쓰며, 프레넬은 재질의 색에서 떼어 냅니다. 세 번 읽던
텍스처는 한 번만 읽습니다.

**효과:** 1인칭 패스가 UHD 630에서 3.10 → 2.71 ms, 1660 SUPER에서 0.148 → 0.120 ms가 됐습니다. *중간* 화질에서 달라진 것은
손의 화소 가운데 많아야 0.016 %이고, 거의 모두 255단계 중 1단계입니다.

**겪은 문제:** 우리는 7만 개쯤 되는 총의 삼각형을 탓하고 있었습니다. 총을 한 가지 색으로만 칠해 보고서야 3.1 ms 가운데 2.6 ms가 화소의 계산인 것을
알았습니다.

*게임 전용.* *참고한 자료:* [PBR Diffuse Lighting for GGX+Smith Microsurfaces](https://www.gdcvault.com/play/1024478/PBR-Diffuse-Lighting-for-GGX) (E. Hammon, GDC 2017).

### 이 장의 작은 것들

* **티 나지 않는 타일** (게임). 땅의 텍스처를 2.1 m 간격의 육각형으로 깔고, 육각형마다 그림의 다른 부분을 보여 주며 좁은 테두리에서 섞습니다. 발표된
  방법은 화소마다 세 곳을 읽습니다. 우리는 셋째 육각형의 무게를 나머지 둘에서 빼고, 둘째는 테두리 가까이에서만 읽습니다. 그러면 평균 한 번 하고 4분의 1만
  읽습니다. 참고한 자료는 [E. Heitz, F. Neyret](https://eheitzresearch.wordpress.com/722-2/) (2018)와
  [Practical Real-Time Hex-Tiling](https://jcgt.org/published/0011/03/05/paper-lowres.pdf) (M.
  Mikkelsen, 2022)입니다.
* **반사 패스가 없는 화질의 웅덩이** (게임). 낮은 화질에서는 물이 비칠 것을 스스로 찾습니다. 맵을 나눈 칸마다 가장 가까운 물체까지의 거리와 높이를 적어 두면,
  광선이 그 거리만큼씩 건너뛰어 대여섯 걸음에 벽을 찾습니다. 벽이 없으면 둥근 하늘 그림을 읽습니다. 이 계산을 빛 계산의 한가운데에 두었을 때는 마른 땅까지
  0.5 ms 느려졌고(1660 SUPER, *중간*), 자리를 옮기자 그러지 않았습니다.
  [거리장](https://dev.epicgames.com/documentation/en-us/unreal-engine/mesh-distance-fields-in-unreal-engine)을
  2차원으로 쓴 것입니다.

---

## 5. 움직이는 것과 부서지는 것

### 29. 벽돌 한 장씩 부서지는 벽

벽이 통째로 사라지면 문처럼 반듯한 구멍이 남습니다. 그렇다고 벽돌 하나하나를 시뮬레이션하면 브라우저도 네트워크도 감당하지 못합니다.

벽 조각은 처음 맞을 때 폭 0.3~1.2 m의 칸으로 나뉩니다. 칸의 경계는 벽 그림의 벽돌 줄눈을 따릅니다. 포탄이 무엇을 없앴는지, 받쳐 줄 것이 없어진 칸은
어디인지, 위층에서 무엇이 무너져 내리는지는 서버와 브라우저가 똑같은 규칙으로 계산합니다. 그래서 메시지에는 없어진 칸의 번호만 담습니다. 찢긴 단면은 워커가 만듭니다.
벽돌 두 겹이 들쭉날쭉하고 회벽은 더 넓게 벗겨집니다. 큰 덩어리는 한 몸으로 떨어지고, 이 모든 일이 프레임마다 정해 둔 시간을 나눠 씁니다.

**효과:** 2층집이 무너지는 프레임은 평소보다 63.5 ms 길었는데 지금은 1.9 ms이고, 그 뒤 45프레임에서도 길어야 9.1 ms입니다(Core
i5-8500). 모두 더하면 일의 양은 오히려 1.5배쯤입니다. 한 프레임에 몰리지 않을 뿐입니다.

*게임 전용.* *더 읽을거리:* [The Art of Destruction in Rainbow Six: Siege](https://www.gdcvault.com/play/1023307/The-Art-of-Destruction-in) (J. L'Heureux, GDC 2016).

### 30. 안에 들어가 설 수 있는 연막

평평한 카드로 만든 구름은 안에서 보면 화면 전체를 몇 겹씩 덮습니다.

후처리가 있는 화질에서는 절반 크기의 화소마다 광선 하나가 구름 속을 걷습니다. 구름의 윤곽은 식이고 뭉게뭉게한 결은 노이즈 텍스처에서 옵니다. 3 m쯤 들어가면 뒤가
전혀 비치지 않으므로 거기서 멈춥니다. 후처리가 없는 화질은 카드를 그대로 씁니다. 대신 화면을 타일로 나눠 어느 깊이부터 연막이 완전히 막는지 계산하고, 그 자리에 연막
색의 벽을 맵보다 먼저 그립니다. 마지막까지 이 벽이 보이는 화소를 스텐실에 표시해 두고, 그 뒤의 카드와 물체는 그리지 않습니다.

**효과:** 연막탄의 연기 속에서 UHD 630이 27.6 → 19.4 ms가 됐습니다. 연막이 아예 없을 때(28.4 ms)보다 빠릅니다.

**겪은 문제:** 스텐실을 프레임마다 지웠더니 연막이 없을 때도 0.84 ±0.22 ms가 들었습니다. 지금은 표시를 남긴 프레임의 다음 프레임에만 지웁니다.

*게임 전용.* *참고한 자료:* [Acceleration Techniques for GPU-based Volume Rendering](https://cs.cit.tum.de/cg/research/publications/2003/acceleration-techniques-for-gpu-based-volume-rendering) (J. Krüger, R. Westermann, 2003).

### 31. 불 위에서 일렁이는 공기

뜨거운 공기는 뒤의 풍경을 일그러뜨립니다. 그런데 지금 그리고 있는 화면은 동시에 읽을 수 없습니다.

25 m 안에서 가장 가까운 불 하나만, 화면에서는 그 불이 있는 네모만 다룹니다. 효과를 그리기 직전에 그 조각을 작은 텍스처에 옮겨 담으면서 점마다 몇 센티미터씩 비껴
읽습니다. 비끼는 방향은 위로 올라가는 물결을 따릅니다. 그런 다음 가장자리를 부드럽게 해서, 불보다 뒤에 있는 화소에만 되얹습니다. 두 단계가 셰이더 하나와 상태 하나를
함께 쓰므로 준비할 파이프라인도 하나입니다.

**효과:** 모습이 좋아졌고, 가까이에 불이 없으면 드는 것이 없습니다. 이것만 따로 재지는 않았습니다. 함께 들어간 새 폭발과 불 전체로는 가장 바쁜 장면의 평균이
5.09 → 5.06 ms로 그대로였습니다(1660 SUPER).

**겪은 문제:** 기록까지 함께 쓰는 업스케일러처럼 한 패스가 그림 두 장을 동시에 그리면 "지금까지의 화면"이 무엇인지 알 수 없습니다. 어느 쪽을 복사할지 부르는
쪽이 알려 줘야 합니다.

*게임 전용.* *더 읽을거리:* [GPU Gems 2, 19장: Generic Refraction Simulation](https://developer.nvidia.com/gpugems/gpugems2/part-ii-shading-lighting-and-shadows/chapter-19-generic-refraction-simulation) (T. Sousa).

### 32. 나무와 풀에 부는 바람

움직이지 않는 나무는 사진 같고, 모두 똑같이 흔들리는 나무는 기계 같습니다.

움직임 세 가지를 겹칩니다. 줄기는 높이의 제곱만큼 기울고, 가지는 위아래로 까딱이고, 가까운 잎은 떱니다. 나무마다 박자가 다르고, 길이 100 m쯤 되는 돌풍이 땅
위를 지나갑니다. 나무의 자리를 정하는 셰이더에는 모두 같은 식이 들어갑니다. 색을 칠할 때도, 먼저 그리는 깊이에서도(둘이 비트까지 같아야 하므로 `invariant`로
표시합니다), 모션 벡터에서도 같습니다. 모션 벡터에는 지난 프레임의 시간을 넣습니다.

**효과:** 시간축 안티앨리어싱을 켜도 잎이 번지지 않습니다. 모션 벡터는 36 m 안의 나무에만 그립니다. 그보다 멀면 가장 센 돌풍에도 한 프레임에 10분의
1화소쯤만 움직입니다.

**겪은 문제:** 멈춘 것의 그림자 맵은 아주 드물게 그리기 때문에, 흔들리던 나무가 그 순간의 모습으로 몇 분씩 박혀 있게 됩니다. 그래서 그림자 맵에는 모든 나무를
멈춘 모습으로 넣고, 잎은 자기가 멈춰 있을 때의 자리에서 그림자를 읽습니다.

*게임 전용.* *더 읽을거리:* [Blowing from the West](https://www.gdcvault.com/play/1027124/Blowing-from-the-West-Simulating) (B. Rockenbeck, GDC 2021),
[GPU Gems 3, 16장: Crysis의 식물](https://developer.nvidia.com/gpugems/gpugems3/part-iii-rendering/chapter-16-vegetation-procedural-animation-and-shading-crysis) (T. Sousa).

### 33. 그림으로 바꾼 먼 나무 (임포스터)

맵을 둘러싼 언덕의 나무 수천 그루를 모두 모델로 그릴 수는 없습니다.

맵을 여는 동안 나무 종류마다 여덟 방향, 다섯 높이에서 사진을 찍어 둡니다. 노멀과 수관이 얼마나 열려 있는지도 함께 담습니다. 멀리서는 시선과 마주 보는 카드 한 장에
가장 가까운 두 높이의 사진을 보여 줍니다. 화소마다 둘 중 하나를 고르면 시간축 안티앨리어싱이 둘을 섞어 줍니다. 빛은 나무가 선 자리에서 계산하므로 사진에 굳어 있지
않습니다. 카드는 그 사진 속 나무의 윤곽대로 자릅니다. 정글 나무는 네모난 카드의 5분의 1만 채우기 때문입니다.

**효과:** 가까운 나무와 먼 나무를 모두 새것으로 바꾸고도 프레임은 그대로이거나 줄었습니다. 비행기에서 본 리옹이 3.54 → 3.32 ms, 재의 섬 숲길이
3.95 → 4.00 ms입니다(1660 SUPER).

**겪은 문제:** 변수 하나의 이름이 함수의 이름과 같았습니다. 우리 번역기는 받아 주었지만 WebGL은 프로그램을 거절했고, 콘솔에 한마디도 없이 먼 나무가 모두
사라졌습니다. 렌더러가 둘이면 둘 다 눈으로 보아야 합니다.

*게임 전용.* *더 읽을거리:* [A forest of octahedral impostors](https://discourse.threejs.org/t/a-forest-of-octahedral-impostors/85735) (three.js 포럼. 우리 기록과 마찬가지로 여러 방향의 사진은 R. Brucks, 카드 자르기는 Humus, 곧 E. Persson의 생각으로 소개합니다).

### 이 장의 작은 것들

* **다음 모델로 자라 가는 나무** (게임). 꼭짓점마다 다음 단계의 모델에서 제자리가 어디인지 알고, 거리에 따라 그리로 옮겨 갑니다. 모델이 바뀌는 순간에는 둘의
  모양이 같습니다. 그 순간 눈에 띄게 달라지는 화소가 정글 나무에서 10.2 %가 아니라 1.0 %입니다.
* **폭발의 압력파** (게임). 파동은 보이지 않고 파동이 한 일만 보입니다. 풀이 누웠다가 일어나고, 땅과 벽에서 먼지가 튑니다. 파동 하나는 숫자 두 줄이고, 풀과
  먼지가 같은 숫자를 읽습니다.

---

## 6. 가장자리와 업스케일링

### 34. 시간축 안티앨리어싱 (TAA)

화소마다 점 하나만 찍어 보면, 가는 선과 잎은 어떤 프레임에서는 맞고 다음 프레임에서는 빗나가 깜빡거립니다.

그래서 화면 전체를 1화소보다 작은 폭으로 여덟 번 비껴 가며 그리고, 지난 화면과 섞습니다. 지난 화면에서 같은 곳이 어디였는지는 깊이로 찾습니다. 우리 것이 좋아진
까닭은 이렇습니다. 새 표본은 화소의 한가운데에 가까이 떨어질수록 무겁게 칩니다. 지난 화면의 색을 이웃의 범위로 자르는 일은 깊이로 보아 다른 물체가 서 있었을 때만
합니다. 덕분에 10프레임이 아니라 20프레임어치를 믿을 수 있습니다. 지난 화면은 3차 필터로 읽고, 가장자리에서는 앞에 있는 물체의 움직임을 따릅니다.

**효과** (가로세로 90 %로 그리고 천천히 둘러볼 때): 잔무늬가 49 %가 아니라 61 % 남고, 깜빡임은 255단계에서 0.86 → 0.74가 됐습니다. 패스의
비용은 0.222 ms에서, 서 있을 때 0.264 ms, 모든 화소가 움직일 때 0.295 ms로 늘었습니다(1660 SUPER).

**겪은 문제:** 처음에는 AO와 반사와 노멀 맵을 의심했습니다. 하나씩 꺼 보니 어느 것도 3 % 넘게 바꾸지 못했습니다.

*게임 전용.* *참고한 자료:* [High Quality Temporal Supersampling](https://advances.realtimerendering.com/s2014/index.html) (B. Karis, SIGGRAPH 2014),
[Temporal Reprojection Anti-Aliasing in INSIDE](https://www.gdcvault.com/play/1022970/Temporal-Reprojection-Anti-Aliasing-in) (L. Pedersen, GDC 2016),
[Filmic SMAA](https://advances.realtimerendering.com/s2016/index.html) (J. Jimenez, SIGGRAPH 2016).
*더 읽을거리:* [A Survey of Temporal Antialiasing Techniques](https://research.nvidia.com/labs/rtr/publication/yang2020survey) (L. Yang, S. Liu, M. Salvi, 2020).

### 35. 스스로 움직이는 것의 모션 벡터

깊이와 카메라만 알면 벽이 지난 프레임에 어디 있었는지 알 수 있습니다. 달리는 사람은 그렇지 않습니다.

병사, 차량, 깃발, 가까운 나무는 반정밀도 그림에 한 번 더 그립니다. 점마다 지난 프레임의 자리에서 지금의 자리를 뺀 값을 적고, 화면을 비껴 그린 몫은 뺍니다.
가만히 서 있는 것은 그리지 않고 깊이로 찾습니다. GUSS에서는 이 그림을 프레임마다 지우지 않습니다. 화소마다 프레임 번호를 함께 적어 두므로, 옛 번호가 남은 곳은
움직이지 않는 곳입니다.

**효과:** 사람 뒤에 잔상이 남지 않습니다. 지우기를 없애자 이 그림을 읽는 다음 패스가 1.07 → 0.83 ms가 됐습니다(UHD 630).

**겪은 문제:** 병사에게는 모션 벡터가 있었는데 손에 든 총에는 없었습니다. 달리는 사람의 총열이 점점이 부서져 보였습니다.

*GUSS:* [example/scene.ts](https://github.com/SteamPasswordStolez/guss/blob/main/example/scene.ts) (그리는 쪽),
[src/gussTiles.ts](https://github.com/SteamPasswordStolez/guss/blob/main/src/gussTiles.ts) (읽는 쪽). 나머지는 게임.
*참고한 자료:* [DOOM(2016) 그래픽 분석](https://www.adriancourreges.com/blog/2016/09/09/doom-2016-graphics-study/) (움직이는 것만 그리는 모션 벡터).

### 36. GUSS 1: 한 번의 패스로 업스케일링

내장 그래픽은 모든 화소를 제때 그리지 못합니다. 그렇다고 패스가 여러 개인 업스케일러를 쓰면 아낀 시간을 도로 다 씁니다.

월드는 가로세로 50~67 %로, 톤 커브까지 입혀서 그립니다. 나머지는 패스 하나가 합니다. 화소에 보이는 것이 지난 프레임에 어디 있었는지 찾고, 지난 화면을 3차
필터로 읽고, 이웃의 범위 안으로 자른 다음 새 표본과 섞습니다. 같은 자리에서 화면과 다음 프레임에 쓸 기록(색마다 10비트, 디더링)과 효과가 쓸 깊이까지 한꺼번에
씁니다. 총이 가린 곳은 그리지 않습니다. 그곳의 기록은 총 뒤에서 이어집니다.

**효과:** 그 전의 업스케일러와 톤 매핑과 가장자리 필터를 합쳐 5.6~6.0 ms이던 일이 3.9 ms가 됐습니다(UHD 630).

**겪은 문제:** 교과서의 것보다 또렷하게 만든 3차 필터가 프레임마다 그림을 0.02화소까지 밀고 있었습니다. 기억을 두 배로 늘려도 또렷해지지 않고 오차만
2.55에서 2.91로 커지는 것을 보고 알아챘습니다. 최소제곱법으로 구한 가중치로 바꾸자 거의 밀리지 않습니다.

*GUSS:* [src/guss.ts](https://github.com/SteamPasswordStolez/guss/blob/main/src/guss.ts).
*참고한 자료:* 34번의 Karis, Pedersen, Jimenez, [FSR 2 문서](https://github.com/GPUOpen-Effects/FidelityFX-FSR2) (지터, 밉 바이어스, 가는 것 지키기),
[언리얼의 TSR](https://dev.epicgames.com/documentation/en-us/unreal-engine/temporal-super-resolution-in-unreal-engine) ("history resurrection").
필터는 T. Laakso 외, "Splitting the Unit Delay" (IEEE Signal Processing Magazine, 1996).

### 37. GUSS 2: 쉬는 타일, 종류마다 다른 셰이더

화면의 많은 부분은 한 프레임에서 세 프레임쯤 그리지 않고 넘어가도 됩니다.

작은 화면을 8 x 8 화소의 네모로 나눕니다. 명암의 차이가 작고, 스스로 움직이는 것이 없고, 카메라가 움직여도 가장자리가 벌어지지 않는 네모는 컴퓨트 셰이더가 쉬게
합니다. 쉬는 네모에는 아주 가까운 깊이를 깔아 두어 깊이 검사가 건너뛰게 합니다. 큰 화면은 네모의 종류(평평한 면, 울퉁불퉁한 면, 가장자리, 쉬는 곳, 하늘)마다
짧은 셰이더를 따로 써서 그립니다. 어느 네모를 그릴지는 카드가 스스로 만든 목록을 따릅니다.

**효과** (둘러보는 동안의 프레임 전체, 총을 든 거리 / 광장):

| | UHD 630 | 1660 Ti, *중간*, 1920 x 1080 |
| --- | --- | --- |
| 원래 크기 | 25.6 / 20.5 ms | 3.2 / 2.7 ms |
| 전에 쓰던 업스케일러 | 23.3 / 18.6 | 2.3 / 2.0 |
| GUSS 2 (1660 Ti에서는 쉬는 네모 없이) | 19.7 / 15.7 | 2.4 / 1.9 |

**겪은 문제:** 네모를 종류별로 나누는 일은 0.15 ms로 예상했는데 1.75 ms가 들었습니다. 비싼 것은 계산이 아니라 건드리는 메모리의 양이었습니다. 지금은
0.52 ms입니다.

*GUSS:* [src/gussRests.ts](https://github.com/SteamPasswordStolez/guss/blob/main/src/gussRests.ts), [src/gussTiles.ts](https://github.com/SteamPasswordStolez/guss/blob/main/src/gussTiles.ts).
*참고한 자료:* [4K Checkerboard in Battlefield 1 and Mass Effect Andromeda](https://www.slideshare.net/DICEStudio/4k-checkerboard-in-battlefield-1-and-mass-effect-andromeda) (G. Wihlidal, 2017),
[Visually Lossless Content and Motion Adaptive Shading in Games](http://leiy.cc/publications/nas/nas-pacmcgit.pdf) (L. Yang 외, 2019),
[Software-based Variable Rate Shading in Call of Duty: Modern Warfare](https://research.activision.com/publications/2020-09/software-based-variable-rate-shading-in-call-of-duty--modern-war) (M. Drobot, 2020),
[Deferred Lighting in Uncharted 4](https://advances.realtimerendering.com/s2016/index.html) (R. El Garawany, SIGGRAPH 2016).

### 38. 학습한 숫자 64개

업스케일러에는 사람이 손으로 고른 가중치가 있고, 모든 화소가 같은 값을 씁니다. 새 표본을 얼마나 믿을지, 지난 화면을 얼마나 믿을지, 얼마나 오래 기억할지, 표본
사이를 얼마나 메울지입니다.

같은 패스를 제 기울기까지 계산하는 컴퓨트 셰이더로 한 번 더 썼습니다. 그리고 뉴런 네 개짜리 아주 작은 신경망을 맵 일곱 곳에서 얻은 192 x 192 조각 300여
개로 가르쳤습니다. 정답은 같은 프레임을 열여섯 번 겹쳐 그린 그림입니다. 이 신경망은 밝기의 차이를 보고 화소마다 위의 네 가중치를 조금씩 옮길 뿐, 색을 지어내지
않습니다.

**효과:** 게임에서는 그 전에 쓰던 학습한 표보다 오차가 4 %, 깜빡임이 9 % 적었습니다. 그런데 한 번도 본 적 없는 공개 예제에서는 이것이 *없는* 쪽이 정답에
더 가깝습니다. 67 %에서 움직일 때 31.9 dB 대 31.4 dB입니다(GUSS 2). 대신 멈춘 화면의 깜빡임은 5분의 1쯤 줄여 줍니다.

**아직 모르는 것:** 게임에서 학습한 것이 전혀 없을 때와는 비교해 보지 않았습니다. 여러분의 장면에서 `learned: false`로 바꿔 보고 눈으로 확인해
주세요.

*GUSS:* [src/gussNet.ts](https://github.com/SteamPasswordStolez/guss/blob/main/src/gussNet.ts), [src/gussNumbers.ts](https://github.com/SteamPasswordStolez/guss/blob/main/src/gussNumbers.ts).
표 전체는 [README](https://github.com/SteamPasswordStolez/guss#what-was-learned)에 있습니다.
*참고한 자료:* [Arm의 신경망 슈퍼 샘플링](https://developer.arm.com/community/arm-community-blogs/b/mobile-graphics-and-gaming-blog/posts/how-arm-neural-super-sampling-works) (색이 아니라 가중치를 내는 신경망),
[SR-LUT](https://github.com/yhjo09/SR-LUT) (Y. Jo, S. Kim, CVPR 2021. 신경망이 배운 것을 표에 담기).

---

## 7. 로딩과 끊김

### 39. 로딩 화면 뒤에서 모두 한 번씩 (파이프라인 미리 만들기)

무언가를 처음 그리는 순간 브라우저와 드라이버가 그것을 컴파일하고, 그동안 게임은 멈춰 섭니다.

그래서 맵을 여는 동안 장면에 있는 셰이더, 정점 배치, 블렌딩, 깊이 설정의 조합을 모두 모아 파이프라인을 나란히 만들어 달라고 합니다. 맵마다 경기를 하며 적어 둔
파이프라인 목록도 게임에 함께 들어 있어서, 처음 온 사람도 곧바로 컴파일을 시작합니다. 조준, 폭발, 이름표처럼 가끔 나오는 것은 보이지 않게 한 번 그려 둡니다.
HUD까지도 로딩 화면 위에 불투명도 0.004로 얹어 둡니다. 0이면 브라우저가 아예 그리지 않습니다.

**효과:** 경기 중에 만들던 파이프라인이 12,241프레임 동안 16개에서 0개가 됐습니다. 조준이 목록에 없던 때에는 첫 조준이 224 ms, 두 번째가 14
ms였습니다(1660 Ti 노트북, 한 번 잰 값).

**겪은 문제:** 로딩은 장면을 두 번 도는데, "한 번만 그려 둔다"는 표시가 붙은 효과들이 첫 바퀴에서 그 기회를 다 써 버렸습니다. 지금은 도구가 모든 맵에서
경기를 해 보고, 뒤늦게 만든 파이프라인이 하나라도 있으면 실패로 끝납니다.

*엔진:* [src/warmup.ts](https://github.com/SteamPasswordStolez/eisenkern/blob/main/src/warmup.ts),
[src/pipelineStore.ts](https://github.com/SteamPasswordStolez/eisenkern/blob/main/src/pipelineStore.ts) (`await engine.ready(scene, camera)`). 목록과 효과와 HUD는 게임.
*참고한 자료:* [언리얼의 PSO 프리캐싱](https://dev.epicgames.com/documentation/en-us/unreal-engine/pso-precaching-for-unreal-engine).

### 40. 느린 종류로 바뀐 배열 (V8의 elements kinds)

경기를 시작하고 얼마쯤 지나면, 행렬에 숫자를 하나 쓸 때마다 메모리가 새로 할당되고 있었습니다.

V8은 `[1.5, 0]`을 맨 숫자의 배열로 저장합니다. 그런데 `postMessage`나 IndexedDB를 거쳐 온 배열은 내용이 무엇이든 객체의 배열로 만듭니다.
그런 배열 하나가(구워 둔 전등의 위치였습니다) `Vector3.fromArray`를 지나갔습니다. three.js가 행렬을 읽을 때도 쓰는 함수입니다. 그 뒤로 컴파일된
이 함수는 만나는 배열을 모두 느린 종류로 바꿔 놓았습니다. 고치는 법은 간단합니다. 그런 배열이 도착하면 평범한 반복문으로 새 배열에 옮겨 적습니다.

**효과:** 전에는 45초 뒤에 월드 행렬 453개 가운데 257개가 느려져 있었고, 지금은 하나도 없습니다. 교전 중 페이지의 한 프레임이 5.11 → 4.68 ms가
됐습니다(Xeon E5-2643 v4, 철문 주둔지, *매우 높음*).

**겪은 문제:** 사실 벤치마크에서는 먼저 보였습니다. 그런데 *낮음*으로 한 실제 경기에서는 나오지 않아 벤치마크의 버릇이겠거니 하고 넘겼습니다. *낮음*에는 방의
전등이 없습니다.

*게임 전용.* 다만 워커를 쓰는 three.js 프로젝트라면 한번 살펴볼 만합니다. *참고한 자료:* [V8의 elements kinds](https://v8.dev/blog/elements-kinds) (M. Bynens),
[V8의 소스](https://chromium.googlesource.com/v8/v8/+/refs/heads/main/src/objects/value-serializer.cc) (`ReadDenseJSArray`).

### 41. 휴대폰: 파일은 적게, 일은 하나씩, 메모리는 돌려주기

휴대폰은 파일마다 오래 기다리고, 빠른 코어가 적고, 메모리를 너무 쓰는 페이지를 닫아 버립니다.

그래서 첫 화면 전에는 거기에 보이는 것만 받습니다. 다른 무기, 드물게 나오는 모델, 대부분의 소리는 페이지가 한가할 때 받습니다. 워커는 차례를 지켜 하나씩 일합니다.
느린 코어 네 개에서는 한꺼번에 하는 쪽이 더 오래 걸렸습니다. 카드에 올린 배열은 돌려줍니다. 스크립트만 쓰던 배열은 `transfer()`로 놓아주고, 브라우저의 손을
거친 배열은 아무도 듣지 않는 포트로 부칩니다.

**효과:** 첫 화면까지 받는 파일이 713개 41.5 MB에서 190개 29.5 MB로, 걸리는 시간이 31.5초에서 25초로, 페이지의 메모리 최고점이 1.4
GB에서 1.2 GB로 줄었습니다. 모두 PC로 휴대폰을 흉내 내어(느리게 한 코어 네 개, 파일마다 40 ms, 50 Mbit/s) 잰 값입니다. 진짜 휴대폰으로는 아직
재지 못했습니다.

**겪은 문제:** 크로미움에서는 이미 카드에 보낸 배열을 `transfer()`로 놓아도 메모리가 돌아오지 않았습니다. 200 MB가 10초 뒤에도 그대로였습니다.
포트로 부치자 240 MB가 그 자리에서 57 MB가 됐습니다.

*게임 전용.* *더 읽을거리:* MDN의 [`ArrayBuffer.transfer()`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/ArrayBuffer/transfer)와
[전송할 수 있는 객체](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Transferable_objects).

### 이 장의 작은 것들

* **한 프레임에 몰리지 않게** (게임). 부서지는 것(벽, 유리, 전등, 책)이 프레임마다 정해 둔 시간 하나를 나눠 씁니다. 144 Hz 화면에서 1.6 ms이고,
  저마다 적어도 한 걸음은 나아갑니다. 폭발한 프레임에는 섬광만 나오고, 먼지와 소리는 다음 프레임부터 시작합니다.
* **거대한 함수 하나** (게임). 워커에 있던 400줄짜리 함수(바이트코드 15 KB)가 경기 한 번에 열여섯 번 컴파일됐고, 다 쓴 결과물을 치우는 동안 페이지의
  모든 스레드가 6 ms씩 멈췄습니다. 작은 함수 서른 남짓으로 나누자 그 순간 가장 긴 프레임이 14 → 9.4 ms가 됐습니다.

---

## 8. 재는 법

### 42. 번갈아 재고 프레임끼리 비교하기 (ABBA)

게임의 똑같은 빌드가 한 번은 3 ms, 조금 뒤에는 7.5 ms로 나왔습니다.

그러니 앞뒤로 따로 돌린 두 결과를 비교하면 안 됩니다. 페이지 하나에서 몇백 프레임마다 켰다 껐다 하거나, 빌드 두 개를 A B B A 순서로 번갈아 돌립니다. 경기
전체를 잴 때는 한 번 녹화해 두고 프레임마다 10 ms씩만 가는 시계로 다시 틉니다. 그러면 어느 빌드에서나 123번째 프레임이 같은 순간이 되므로 프레임끼리 뺄 수
있습니다. 여러 번 잰 값이 벌어진 폭보다 작은 차이는 없는 것으로 칩니다.

**효과:** 똑같은 빌드를 페이지 두 개에서 열면 5 ms 가운데 ±0.3 ms쯤 차이가 납니다. 한 페이지 안에서 켜고 끄면 ±0.02~0.15 ms로 줄어듭니다.

**겪은 문제:** 새로 연 페이지의 첫 바퀴는 프로세서에 따라 7~39 % 느립니다. 그래서 첫 바퀴는 버립니다. 또 쉬지 않고 프레임을 밀어 넣으면 줄 서는 시간을
재게 됩니다. 페이지가 GPU 프로세스를 기다린 시간이 그때 마침 하고 있던 일의 비용으로 적힙니다.

### 43. 카드의 시계, 빠르기, 열

자바스크립트는 그래픽 카드가 얼마나 오래 일하는지 볼 수 없습니다.

WebGPU의 타임스탬프 쿼리로 패스마다 시작과 끝을 찍습니다. 브라우저가 이 값을 0.1 ms 단위로 뭉개므로 여러 프레임의 평균만 믿을 수 있습니다. 게다가 카드는
뜨거워지면 느려집니다. 그래서 언제나 똑같은 일을 하는 패스 하나를 자로 삼아, 그 값이 달라진 바퀴는 보정하거나 버립니다. 우리 노트북의 카드는 게임을 2분쯤 하면 87
°C가 되고, 잰 시간의 47 % 동안 스스로 속도를 늦췄습니다.

**겪은 문제:** WebGL의 타이머와 WebGPU의 타이머는 서로 다른 범위를 잽니다. UHD 630에서 WebGPU가 8~10 ms 느려 보였는데, 여러 프레임을
스톱워치로 재니 3.4 ms였습니다. 게임 안의 성능 표시는 한동안 숨은 WebGL 캔버스를 재고 있었습니다. 카드가 5.9 ms를 쓰는데 2.45 ms라고 적었습니다. 빌린 리눅스 컴퓨터에서는 거꾸로였습니다. WebGL의 타이머가 카드가 다음 명령을 기다리는 시간까지 세어서, three.js의 가장 느린 1 %가 6 ms가 아니라 13 ms로 나왔습니다. 그 뒤로는 재는 동안 프레임마다 카드에 다른 일을 더 주어, 기다리지 않고 최고 클럭에 머물게 합니다.

*GUSS:* [example/clock.ts](https://github.com/SteamPasswordStolez/guss/blob/main/example/clock.ts)는 그대로 가져다 쓸 수 있는 작은 패스 타이머입니다.
*더 읽을거리:* [타임스탬프의 정밀도(크롬)](https://developer.chrome.com/docs/web-platform/webgpu/developer-features),
[WebGPU에서 시간 재기](https://webgpufundamentals.org/webgpu/lessons/webgpu-timing.html).

### 44. 정말 같은 그림인가

"똑같아 보인다"는 결과가 아닙니다.

시계를 모두 멈추고 난수를 고정한 다음, 한 페이지에서 같은 프레임을 옛 방법과 새 방법으로 그립니다. 그리고 몇 화소가 얼마나 다른지 셉니다. 먼저 옛 방법끼리 비교해
두어야 합니다. 그 숫자를 모르면 새 숫자에는 뜻이 없습니다. 그림이 달라지는 기법에는 정답을 따로 만듭니다. 가장자리라면 같은 프레임을 열여섯 번 겹쳐 그린 그림,
AO라면 상자에 광선을 쏘아 구한 값입니다.

**효과:** 공개 엔진의 시험 페이지는 작은 장면 129개를 EISENKERN과 three.js로 나란히 그립니다. 그리는 도중에 장면을 바꿔 보기도 합니다. 1.1.0
판에서 틀린 장면 44개를 찾아냈고, 지금은 모두 고쳤습니다.

**겪은 문제:** JPEG를 거친 그림에서는 화소 하나의 1단계 차이가 8 x 8 블록 전체의 잡음이 됩니다. 그 숫자를 믿고 멀쩡한 표 하나를 버린 적이 있습니다. 총
옆에서 반짝이던 띠(7번)는 멈춘 그림 어디에도 나오지 않았습니다.

*엔진:* [test/](https://github.com/SteamPasswordStolez/eisenkern/tree/main/test), [브라우저에서 바로 해 보기](https://steampasswordstolez.github.io/eisenkern/test/).

### 45. 스위치가 정말 켜져 있었나

차이가 없다고 나온 실험은 그냥 돌지 않은 것일 수도 있습니다.

우리는 바꾼 것마다 주소로 켜고 끄는 스위치를 답니다. 재는 도구는 시간만이 아니라 새 길로 간 것이 몇 번인지도 적습니다. 새로 만든 확인 도구에는 먼저 일부러 틀린
것을 넣어 보고, 그것을 찾아내는지부터 봅니다.

이렇게 하기 전에 **겪은 문제**들입니다.

* 3번의 번들은 이틀 동안 한 번도 쓰이지 않았습니다. 그사이 실험 두 가지를 "이득 없음"으로 접었는데, 새 길로 간 그리기가 하나도 없었습니다.
* multi-draw-indirect로 번 시간은 우리가 시험하던 브라우저에만 있었습니다(4번).
* 주소에서 낱말 하나를 빠뜨리자 엔진이 아니라 WebGL 2 렌더러가 열렸고, 총소리를 바꾼 것이 1.6 ms를 번 것처럼 보였습니다.
* 잘못된 번들을 찾는 도구는 일부러 넣은 잘못 다섯 가지를 처음에는 하나도 못 찾았습니다. 그려지지도 않는 물체에 넣었기 때문입니다.

### 이 장의 작은 것들

* **컴파일러에게 물어보기** (방법). Mesa의 공개된 인텔 컴파일러를 쓰면 카드 없이도 셰이더의 명령 수를 셀 수 있습니다. 세어 보니 맵을 칠하는 셰이더는 거의
  다 레지스터가 128~156개 필요했습니다. 스레드 하나가 가진 것은 128개라서, 한 번에 16화소가 아니라 8화소씩 돌고 있었습니다(한도는 [인텔의 Gen9
  안내서](https://cdrdv2-public.intel.com/671201/graphics-api-performance-guide-2-5.pdf)에 나옵니다).
  순서를 고치자 화면 전체에서 24~32 %가 줄어든다는 계산이 나왔습니다. 하지만 계산은 시간이 아닙니다. 나중에 진짜 UHD 630으로 재 보니 그런 절벽은 없었고,
  1660 SUPER에서는 명령 45~70개를 줄여도 0 ms였습니다.

---

## 9. 해 보고 버린 것

모두 만들어 보았거나 적어도 재 본 것들입니다. 마지막 칸은 따로 적지 않았다면 증명한 것이 아니라 우리가 짐작하는 까닭입니다.

**컬링과 그리기 명령**

| 무엇을 | 잰 값 | 우리가 아는 까닭 |
| --- | --- | --- |
| 카드에서 하는 오클루전 컬링(두 단계, 깊이 피라미드) | 1660 SUPER: 월드 패스는 0.05~0.19 ms 줄었지만 프레임은 0.06~0.17 ms *늘었다*. UHD 630, 화소마다 표본 4개: 6.7 ms 늘었다 | 깊이 프리패스 뒤에는 가려진 화소가 거의 공짜인데 피라미드와 두 번째 검사는 그렇지 않다. 엔진에는 다른 장면을 위해 남겨 두었고 기본으로 꺼져 있다 |
| 벽을 8 m 덩어리로 나눠 집 뒤에 숨었는지 카드가 묻기 | 1660 Ti: 프레임이 0.13 ms 줄기도, 0.05 ms 늘기도 했다. 페이지는 0.04 ms 늘었다 | 이미 프로세서가 발목을 잡고 있었다 |
| 건물 부품까지 카드가 골라 그리기 한 번으로 | 1660 Ti: 3.54 → 3.59 ms. 페이지 5.59 → 5.46 ±0.4 | 오차 안이다. 결론이 아니라 보류 |
| 그 일을 간접 디스패치로 나눠 맡기기 | 크롬의 GPU 프로세스에서 하나에 0.28 ms (RTX 3060, 리눅스) | 브라우저가 크기를 제 셰이더로 먼저 검사하는 듯하다. 간접 그리기는 몇 마이크로초다 |
| 먼 집들을 한 모델로 합치기(HLOD) | 120 m 밖의 집을 아예 빼도 0.09~0.23 ms (1660 SUPER) | 얻을 수 있는 최대가 시작하기에 너무 작았다 |
| 이웃한 렌더 번들을 하나로 합치기 | GPU 프로세스에서 0.11 ±0.12 ms 줄었다 (1660 Ti 노트북) | 오차 안이다 |
| 워커 스레드에서 그리기 | 명령 수가 비슷한 시험에서 초당 209 → 311프레임. 대신 입력부터 명령까지 4.45 → 6.27 ms | 페이지 시간의 86~93 %를 쓰는 GPU 프로세스가 곧바로 다음 벽이 된다 |

**셰이더**

| 무엇을 | 잰 값 | 우리가 아는 까닭 |
| --- | --- | --- |
| 빛과 색을 반정밀도(f16)로 | UHD 630: 월드 패스 21.23 → 21.64 ms. 1660 SUPER: 0.006~0.019 ms 줄었다 | 색을 다루는 계산이 적고, 온전한 정밀도와 만날 때마다 변환이 든다 |
| 경기 내내 같은 숫자를 셰이더 글에 박아 넣기 | UHD 630: 21.23 → 21.32 ms | 모른다. 컴파일러는 명령이 5~9 % 줄었다고 셌다 |
| 그림자 필터를 세 벌 대신 한 벌로 | 0.055 ms 늘었다 (1660 SUPER). 그림자 맵을 한 장에 모으면 0.013 ms 늘었다 (1660 Ti) | 필터를 쓰는 화소 묶음 열에 여덟아홉은 어차피 한 벌만 돌린다 (세어 봄) |
| 해의 그림자를 화면 크기 그림에 따로 그려 두기 | 그 패스만 0.17~0.19 ms (1660 SUPER). 벽과 땅에서 그림자를 아예 빼면 0.16~0.19 ms가 준다 (1660 Ti) | 남는 것이 없다 |
| 구운 빛을 세 번 대신 두 번에 읽기 | 많아야 0.010~0.013 ms (1660 Ti) | 오차를 감수할 만하지 않다 |
| 빛을 월드 축에서 계산하기, 거울 계산은 거울에만, 늘 같은 숫자 빼기 | 이런 것 다섯 가지를 모두 합쳐 1.8~2.2 ms 가운데 0.04~0.07 ms (1660 SUPER). 남겨 두었지만 바란 것은 0.2 ms였다 | 깎는 일에는 끝이 있다 |

**패스** (1660 SUPER)

| 무엇을 | 잰 값 | 우리가 아는 까닭 |
| --- | --- | --- |
| 반사 광선을 목록으로 모아 컴퓨트 셰이더로 | 세 방향에서 +0.010, +0.059, -0.014 ms | 작은 화소의 3~18 %만 광선을 쏘는데, 목록을 만들고 간접으로 부르는 비용이 이득을 먹었다 |
| 먼지 물결과 연막 그늘을 네모 하나에 모두 | 0.57 → 0.75 ms, 다듬어서 0.59 → 0.68 ms | 함께 쓰는 계산은 싸고 저마다 따로 하는 계산이 비싸다 |
| 안티앨리어싱 뒤의 화면을 11, 11, 10비트로 | 0.03 ms 줄었다 | 겹겹이 얹은 연기가 255단계 가운데 3단계까지 노래졌다 |
| 블룸의 작은 그림들을 텍스처 한 장에 | 패스 열 개 → 일곱 개, 0.014 ms 늘었다 | 가장 넓은 단계의 화소 하나가 256번을 읽게 된다 |
| 자리 잡은 화소는 AO 탐색을 건너뛰기 | 0.398 → 0.379 ms | 쉴 수 있는 화소가 21~45 %뿐이다 |
| 구운 빛 위에 튕긴 색까지 얹기 | 0.226 ms | 차이를 네 배로 키워야 겨우 보였다 |
| 먼 나무 카드의 깊이를 먼저 그리기 | 비행기에서 볼 때 0.14~0.33 ms 늘었다 | 비용은 겹침이 아니라 카드의 빈 곳에서 나온다 |
| 먼 나무의 안개를 꼭짓점에서 계산하기 | 비행기에서 볼 때 3.44 → 3.52 ms | 모른다 |

**도형, 텍스처, 로딩, 소리**

| 무엇을 | 잰 값 | 우리가 아는 까닭 |
| --- | --- | --- |
| 땅을 요철 대신 촘촘한 메시로 | 2.08 ms 대 2.60 ms (1660 SUPER) | 10 cm짜리 돌에는 1 cm마다 꼭짓점이 필요하다 |
| 총에서 보일 수 있는 삼각형만 그리기 | 삼각형 71,131 → 43,600개, 0.002 ms (1660 Ti, *중간*) | 비용은 화소에 있었다 |
| 카드용으로 압축한 텍스처를 보내기 | 텍스처 열 장이 지금은 6.2 MB, UASTC로 44.6 MB, ETC1S로 6.8 MB이지만 눈에 띄게 어긋난다 | 대신 카드에서 압축한다([13번](#13-그래픽-카드에서-만드는-블록-압축-텍스처)) |
| 첫 화면에 쓰는 파이프라인부터, 나머지는 나중에 | 첫 화면까지 21.9 → 22.5초 | 모른다 |
| 소리의 위치를 128표본마다 한 번만 읽기 | 노드만 따로 잰 시험은 코어의 24 → 4 %를 약속했다. 경기에서는 21.3 → 21.2 % | 그 시험은 움직임을 미리 예약해 두었는데 게임은 그러지 않는다 |

공통점이 하나 있습니다. 대부분 종이 위에서는 확실해 보였습니다. 가장 싸게 알아내는 방법은 그것을 통째로 빼 보고, 얻을 것이 얼마나 있는지부터 보는 것이었습니다.

---

## 라이선스와 고칠 곳

두 저장소의 코드는 MIT 라이선스입니다. 생각을 빌려 온 곳은 항목마다, 그리고 소스 파일의 머리말에 적어 두었습니다. 숫자나 출처가 틀린 곳을 찾으셨다면
[이슈](https://github.com/SteamPasswordStolez/eisenkern/issues)로 알려 주세요.

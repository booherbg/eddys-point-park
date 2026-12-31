// The game's service worker (small fixes Task 82; Blaine, 2026-11-10: "playing on the plane thursday would be great").
// On install it saves every file the deploy publishes under a cache named for the version, serves them cache-first,
// and on activate deletes the caches of other versions. The deploy (scripts/deploy-web.sh) replaces the two
// placeholders below: the version, and the guide's file list. scripts/sw-test.mjs holds that every file the deploy
// copies into the build is listed here.
var VERSION = "0.6.29917";
var CACHE = "loopy-" + VERSION;

// Every file the deploy copies from web/, plus app.wasm. loading-rides.js is copied only once the forge writes it, and
// a cache.add of a missing file would fail the whole install, so it is fetched on its own below and may be absent.
var CORE = [
  "./",
  "index.html",
  "mq_js_bundle.js",
  "live-art.js",
  "live-art-missing.js",
  "sound.js",
  "sound-worker.js",
  "synth_worker.wasm",
  "storage.js",
  "loading.js",
  "loading-coaster.js",
  "manifest.webmanifest",
  "icon-192.png",
  "icon-512.png",
  "app.wasm"
];
var OPTIONAL = ["loading-rides.js"];
// Live art's files (live sharp art Task 9): the worker pool, the worker, the store and the drawing wasm. They are fetched
// only when she turns the Dev panel's Up close row on, and saved the first time they are, so a player who never does
// never downloads them. Never in install. (live-art.js, the small guard the page always loads, is in CORE.)
var ON_DEMAND = [
  "live-art-pool.js",
  "live-art-worker.js",
  "live-art-store.js",
  "live-art-pack.js",
  "forge_live.wasm"
];
// The family packs (live sharp art Task 10b) and their indexes, art-2x/ and art-3x/: up to 62 MB beside the game. The page's
// own store (IndexedDB) keeps what it takes from them, so the worker neither saves them nor answers for them: they go to the
// network as they are. Off never asks for one.
// The manual beside the game: guide/index.html and its pictures, written by the deploy.
var GUIDE = ["guide/", "guide/i/1020.png","guide/i/1021.png","guide/i/1022.png","guide/i/1026.png","guide/i/1027.png","guide/i/1028.png","guide/i/1029.png","guide/i/1030.png","guide/i/1031.png","guide/i/1034.png","guide/i/1035.png","guide/i/1037.png","guide/i/1046.png","guide/i/1063.png","guide/i/1064.png","guide/i/1065.png","guide/i/1066.png","guide/i/1067.png","guide/i/1068.png","guide/i/1069.png","guide/i/1070.png","guide/i/1071.png","guide/i/1072.png","guide/i/1073.png","guide/i/1074.png","guide/i/1076.png","guide/i/1077.png","guide/i/1078.png","guide/i/1079.png","guide/i/1080.png","guide/i/1081.png","guide/i/1082.png","guide/i/1083.png","guide/i/1084.png","guide/i/1085.png","guide/i/1086.png","guide/i/1087.png","guide/i/1088.png","guide/i/1089.png","guide/i/1090.png","guide/i/1098.png","guide/i/1099.png","guide/i/1100.png","guide/i/1101.png","guide/i/1102.png","guide/i/1103.png","guide/i/1104.png","guide/i/1105.png","guide/i/1106.png","guide/i/1107.png","guide/i/1108.png","guide/i/1109.png","guide/i/1110.png","guide/i/1111.png","guide/i/1112.png","guide/i/1113.png","guide/i/1114.png","guide/i/1115.png","guide/i/1116.png","guide/i/1117.png","guide/i/1118.png","guide/i/1119.png","guide/i/1120.png","guide/i/1121.png","guide/i/1122.png","guide/i/1123.png","guide/i/1124.png","guide/i/1125.png","guide/i/1126.png","guide/i/1127.png","guide/i/1128.png","guide/i/1129.png","guide/i/1130.png","guide/i/1131.png","guide/i/1132.png","guide/i/1133.png","guide/i/1134.png","guide/i/1135.png","guide/i/1136.png","guide/i/1137.png","guide/i/1138.png","guide/i/1139.png","guide/i/1140.png","guide/i/1141.png","guide/i/1142.png","guide/i/1143.png","guide/i/1144.png","guide/i/1145.png","guide/i/1146.png","guide/i/1147.png","guide/i/1148.png","guide/i/1149.png","guide/i/1150.png","guide/i/1151.png","guide/i/1152.png","guide/i/1153.png","guide/i/1154.png","guide/i/1155.png","guide/i/1156.png","guide/i/1157.png","guide/i/1158.png","guide/i/1401.png","guide/i/1402.png","guide/i/1419.png","guide/i/1442.png","guide/i/1443.png","guide/i/1444.png","guide/i/1445.png","guide/i/1480.png","guide/i/1481.png","guide/i/1482.png","guide/i/1483.png","guide/i/1484.png","guide/i/1485.png","guide/i/1486.png","guide/i/1489.png","guide/i/1490.png","guide/i/1491.png","guide/i/1493.png","guide/i/1499.png","guide/i/1500.png","guide/i/1501.png","guide/i/1502.png","guide/i/1503.png","guide/i/1506.png","guide/i/1507.png","guide/i/1508.png","guide/i/1509.png","guide/i/1510.png","guide/i/1511.png","guide/i/1680.png","guide/i/1712.png","guide/i/1750.png","guide/i/1778.png","guide/i/1818.png","guide/i/2109.png","guide/i/2217.png","guide/i/2395.png","guide/i/2477.png","guide/i/2549.png","guide/i/2758.png","guide/i/2846.png","guide/i/2918.png","guide/i/2972.png","guide/i/29832.png","guide/i/29952.png","guide/i/30312.png","guide/i/30373.png","guide/i/3064.png","guide/i/3196.png","guide/i/34112.png","guide/i/34273.png","guide/i/38521.png","guide/i/51387.png","guide/i/51392.png","guide/i/51397.png","guide/i/51402.png","guide/i/51407.png","guide/i/51412.png","guide/i/51417.png","guide/i/51432.png","guide/i/51437.png","guide/i/51442.png","guide/i/58723.png","guide/i/6201.png","guide/i/6438.png","guide/i/6550.png","guide/i/66304.png","guide/i/66424.png","guide/i/66496.png","guide/i/66734.png","guide/i/66846.png","guide/i/67136.png","guide/i/67712.png","guide/i/67993.png","guide/i/68073.png","guide/i/68239.png","guide/i/68447.png","guide/i/68539.png","guide/i/68595.png","guide/i/68663.png","guide/i/68743.png","guide/i/905.png","guide/i/906.png","guide/i/907.png","guide/i/908.png","guide/i/909.png","guide/i/910.png","guide/i/911.png","guide/i/912.png","guide/i/914.png","guide/i/918.png","guide/i/919.png","guide/i/920.png","guide/i/921.png","guide/i/924.png","guide/i/925.png","guide/i/927.png","guide/i/928.png","guide/i/930.png","guide/i/965.png","guide/index.html","guide/p/animal-barn-swallow.html","guide/p/animal-bat.html","guide/p/animal-blue-jay.html","guide/p/animal-bluegill.html","guide/p/animal-brook-trout.html","guide/p/animal-butterfly.html","guide/p/animal-cardinal.html","guide/p/animal-carolina-wren.html","guide/p/animal-cedar-waxwing.html","guide/p/animal-channel-catfish.html","guide/p/animal-crossbill.html","guide/p/animal-duck.html","guide/p/animal-eastern-chipmunk.html","guide/p/animal-frog.html","guide/p/animal-gray-squirrel.html","guide/p/animal-green-darner.html","guide/p/animal-heron.html","guide/p/animal-hummingbird.html","guide/p/animal-karner-blue.html","guide/p/animal-kingfisher.html","guide/p/animal-largemouth-bass.html","guide/p/animal-monarch.html","guide/p/animal-muskrat.html","guide/p/animal-owl.html","guide/p/animal-painted-turtle.html","guide/p/animal-parakeet.html","guide/p/animal-rabbit.html","guide/p/animal-red-winged-blackbird.html","guide/p/animal-ring-billed-gull.html","guide/p/animal-river-otter.html","guide/p/animal-robin.html","guide/p/animal-screech-owl.html","guide/p/animal-songbird.html","guide/p/animal-swallowtail.html","guide/p/animal-trumpeter-swan.html","guide/p/animal-white-tailed-deer.html","guide/p/animal-wood-duck.html","guide/p/animal-woodpecker.html","guide/p/bench.html","guide/p/bin.html","guide/p/climber-creeper.html","guide/p/climber-honeysuckle.html","guide/p/climber-rose.html","guide/p/coaster-bobsled.html","guide/p/coaster-boomerang.html","guide/p/coaster-chairlift.html","guide/p/coaster-dinghyslide.html","guide/p/coaster-family.html","guide/p/coaster-hangingmonorail.html","guide/p/coaster-inverted.html","guide/p/coaster-invertedimpulse.html","guide/p/coaster-logflume.html","guide/p/coaster-looper.html","guide/p/coaster-mine.html","guide/p/coaster-monorail.html","guide/p/coaster-mouse.html","guide/p/coaster-riverrafts.html","guide/p/coaster-rocketcoaster.html","guide/p/coaster-splashboats.html","guide/p/coaster-steamtrain.html","guide/p/coaster-swinging.html","guide/p/coaster-wooden.html","guide/p/fence-hedge.html","guide/p/fence-picket.html","guide/p/fence-stone.html","guide/p/fence-wooden.html","guide/p/fountain.html","guide/p/gu-credits.html","guide/p/gu-decisions.html","guide/p/gu-differs.html","guide/p/gu-glossary.html","guide/p/gu-numbers.html","guide/p/gu-pictures.html","guide/p/gu-references.html","guide/p/gu-rules.html","guide/p/gu-whats.html","guide/p/guest-crowds.html","guide/p/guest-energy.html","guide/p/guest-hunger.html","guide/p/guest-mood.html","guide/p/guest-nausea.html","guide/p/guest-say.html","guide/p/guest-thirst.html","guide/p/guest-toilet.html","guide/p/house-fun.html","guide/p/house-haunted.html","guide/p/howto-banks.html","guide/p/howto-block-brakes.html","guide/p/howto-breakdowns.html","guide/p/howto-coaster.html","guide/p/howto-copy.html","guide/p/howto-crowds.html","guide/p/howto-doors.html","guide/p/howto-everything-in-one-spot.html","guide/p/howto-expert.html","guide/p/howto-flat-ride.html","guide/p/howto-food-court.html","guide/p/howto-gate.html","guide/p/howto-hills.html","guide/p/howto-lift.html","guide/p/howto-litter.html","guide/p/howto-money-rides.html","guide/p/howto-path.html","guide/p/howto-plants.html","guide/p/howto-queue.html","guide/p/howto-railway.html","guide/p/howto-ratings.html","guide/p/howto-second.html","guide/p/howto-test.html","guide/p/howto-things-to-do.html","guide/p/howto-towns.html","guide/p/howto-track-edit.html","guide/p/howto-tunnel.html","guide/p/lamp.html","guide/p/maze-year.html","guide/p/music-calypso.html","guide/p/music-chiptune.html","guide/p/music-circus-march.html","guide/p/music-gamelan.html","guide/p/music-hoedown.html","guide/p/music-jazz.html","guide/p/music-jig.html","guide/p/music-organ.html","guide/p/music-park.html","guide/p/music-shanty.html","guide/p/music-songs.html","guide/p/music-stars.html","guide/p/music-waltz.html","guide/p/nature-animals.html","guide/p/nature-habitats.html","guide/p/nature-loop.html","guide/p/nature-seasons.html","guide/p/park-buttons.html","guide/p/park-capacity.html","guide/p/park-controls.html","guide/p/park-gate.html","guide/p/park-goals.html","guide/p/park-land.html","guide/p/park-money.html","guide/p/park-new-map.html","guide/p/park-one-hand.html","guide/p/park-rating.html","guide/p/park-research.html","guide/p/park-ride-numbers.html","guide/p/park-sandbox.html","guide/p/park-trains.html","guide/p/park-view.html","guide/p/path.html","guide/p/plant-balsamfir.html","guide/p/plant-birdbath.html","guide/p/plant-birdblind.html","guide/p/plant-birdfeeder.html","guide/p/plant-birdhouse.html","guide/p/plant-brushpile.html","guide/p/plant-bughotel.html","guide/p/plant-bush.html","guide/p/plant-bushbird.html","guide/p/plant-bushheart.html","guide/p/plant-bushrabbit.html","guide/p/plant-buttercups.html","guide/p/plant-cactus.html","guide/p/plant-cattails.html","guide/p/plant-dogwood.html","guide/p/plant-feedingstation.html","guide/p/plant-ferns.html","guide/p/plant-flowersblue.html","guide/p/plant-flowerspink.html","guide/p/plant-flowersred.html","guide/p/plant-flowersviolet.html","guide/p/plant-flowerswhite.html","guide/p/plant-flowersyellow.html","guide/p/plant-gardenfountain.html","guide/p/plant-gazebo.html","guide/p/plant-hayrack.html","guide/p/plant-hedge.html","guide/p/plant-hutch.html","guide/p/plant-japanesemaple.html","guide/p/plant-jumpingjets.html","guide/p/plant-lilypads.html","guide/p/plant-log.html","guide/p/plant-lupines.html","guide/p/plant-marshmarigold.html","guide/p/plant-milkweed.html","guide/p/plant-mosobamboo.html","guide/p/plant-mossyboulder.html","guide/p/plant-owlbox.html","guide/p/plant-paperbirch.html","guide/p/plant-poppies.html","guide/p/plant-redcedar.html","guide/p/plant-rockcascade.html","guide/p/plant-snowyboulder.html","guide/p/plant-speckledalder.html","guide/p/plant-splashrock.html","guide/p/plant-staghornsumac.html","guide/p/plant-sunflowers.html","guide/p/plant-tallgrass.html","guide/p/plant-tieredfountain.html","guide/p/plant-topiaryball.html","guide/p/plant-topiarycone.html","guide/p/plant-treeblossom.html","guide/p/plant-treecypress.html","guide/p/plant-treeoak.html","guide/p/plant-treepalm.html","guide/p/plant-treepine.html","guide/p/plant-treepoplar.html","guide/p/plant-treeround.html","guide/p/plant-treesmall.html","guide/p/plant-treesycamore.html","guide/p/plant-treewillow.html","guide/p/plant-trough.html","guide/p/plant-tulips.html","guide/p/plant-tussocksedge.html","guide/p/plant-winterberry.html","guide/p/queue-tv.html","guide/p/queue.html","guide/p/ride-boathire.html","guide/p/ride-boattour.html","guide/p/ride-bumpercars.html","guide/p/ride-carousel.html","guide/p/ride-cinema.html","guide/p/ride-circus.html","guide/p/ride-coaster-carride-.html","guide/p/ride-coaster-ghosttrain-.html","guide/p/ride-coaster-gokarts-.html","guide/p/ride-coaster-pedalcars-.html","guide/p/ride-droptower.html","guide/p/ride-elevator.html","guide/p/ride-ferriswheel.html","guide/p/ride-ferry.html","guide/p/ride-flyingsaucers.html","guide/p/ride-invertership.html","guide/p/ride-launchtower.html","guide/p/ride-magiccarpet.html","guide/p/ride-maze.html","guide/p/ride-observationtower.html","guide/p/ride-outdoorcinema.html","guide/p/ride-pirateship.html","guide/p/ride-simulator.html","guide/p/ride-spacerings.html","guide/p/ride-spiralslide.html","guide/p/ride-teacups.html","guide/p/ride-tiltwheel.html","guide/p/ride-topspin.html","guide/p/ride-trampoline.html","guide/p/ride-waveswinger.html","guide/p/sign.html","guide/p/staff-entertainer.html","guide/p/staff-handyman.html","guide/p/staff-mechanic.html","guide/p/staff-naturalist.html","guide/p/stall-animalfood.html","guide/p/stall-balloon.html","guide/p/stall-bigrestrooms.html","guide/p/stall-burger.html","guide/p/stall-cashmachine.html","guide/p/stall-coffee.html","guide/p/stall-cottoncandy.html","guide/p/stall-doughnut.html","guide/p/stall-drinks.html","guide/p/stall-falafel.html","guide/p/stall-friedchicken.html","guide/p/stall-fries.html","guide/p/stall-funnelcake.html","guide/p/stall-hats.html","guide/p/stall-hotdog.html","guide/p/stall-icecream.html","guide/p/stall-infobooth.html","guide/p/stall-lemonade.html","guide/p/stall-photobooth.html","guide/p/stall-pizza.html","guide/p/stall-popcorn.html","guide/p/stall-pretzel.html","guide/p/stall-toffeeapple.html","guide/p/stall-toilets.html","guide/p/table.html","guide/p/wild-asters.html","guide/p/wild-clover.html","guide/p/wild-violets.html"];

self.addEventListener("install", function (event) {
  event.waitUntil(caches.open(CACHE).then(function (cache) {
    // The page and the game must all arrive or the install fails and the old version stays; the rest are best effort.
    // cache: "reload" skips the browser's HTTP cache (Pages lets it keep a file 10 minutes), so an older index or wasm
    // never lands in the new version's cache.
    var fresh = function (u) { return new Request(u, { cache: "reload" }); };
    return cache.addAll(CORE.map(fresh)).then(function () {
      return Promise.all(OPTIONAL.concat(GUIDE).map(function (url) {
        return cache.add(fresh(url)).catch(function () {});
      }));
    });
  }).then(function () { return self.skipWaiting(); }));
});

self.addEventListener("activate", function (event) {
  event.waitUntil(caches.keys().then(function (names) {
    return Promise.all(names.filter(function (n) { return n !== CACHE; }).map(function (n) { return caches.delete(n); }));
  }).then(function () { return self.clients.claim(); }));
});

// Cross-origin isolation (ten thousand guests Task 9a, Blaine, 2026-12-07: "that sounds good let's see if it works"). A page
// shares memory with a worker (Task 9b) only when it is `crossOriginIsolated`, which asks for Cross-Origin-Opener-Policy
// same-origin and Cross-Origin-Embedder-Policy require-corp on the page and on every worker script it starts. GitHub Pages
// sets no headers, so this worker re-makes each same-origin answer it gives with them. The pattern is a well-known one (a
// service worker that re-serves a page with these headers, as the open-source coi-serviceworker does); this is written
// fresh and takes none of its code. Cross-Origin-Resource-Policy same-origin keeps a copy of ours from being embedded by
// another site. An error, an opaque answer or a redirect cannot be re-made and goes on as it is.
function isolate(res) {
  if (!res || res.type === "error" || res.type === "opaque" || res.type === "opaqueredirect" || res.status === 0) { return res; }
  var headers = new Headers(res.headers);
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Embedder-Policy", "require-corp");
  headers.set("Cross-Origin-Resource-Policy", "same-origin");
  // The body is handed on as it is, never read here, so a cached answer is consumed once: by whoever asked for it.
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: headers });
}

self.addEventListener("fetch", function (event) {
  var req = event.request;
  if (req.method !== "GET") { return; }
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) { return; }
  if (/\/art-[0-9]+x\//.test(url.pathname)) { return; }
  // The deploy stamps ?v=<build> on the page's scripts and the wasm; the cache holds each file once, so ignore it.
  var later = ON_DEMAND.indexOf(url.pathname.slice(url.pathname.lastIndexOf("/") + 1)) >= 0;
  event.respondWith(caches.match(req, { ignoreSearch: true }).then(function (hit) {
    if (hit) { return isolate(hit); }
    return fetch(req).then(function (res) {
      // An on-demand file is saved the first time it comes, under this version's cache; a failed fetch saves nothing.
      if (later && res.ok) {
        var copy = res.clone();
        event.waitUntil(caches.open(CACHE).then(function (cache) { return cache.put(req, copy); }).catch(function () {}));
      }
      return isolate(res);
    }, function () {
      // Offline and not saved: a page open falls back to the saved game page.
      if (req.mode === "navigate") {
        return caches.match(url.pathname.indexOf("/guide/") >= 0 ? "guide/index.html" : "index.html").then(isolate);
      }
      return Response.error();
    });
  }));
});

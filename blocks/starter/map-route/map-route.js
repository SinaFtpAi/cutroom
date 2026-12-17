// Offline map engine for the reusable starter/map-route block (task
// P5.15, feature F-43b). It is a pure function of the resolved cue
// variables and seek time: no clock, no randomness, no network. All
// data arrives from the inline script's declared HyperFrames variables
// as plain strings and numbers, so a map reel carries data only.
(function () {
  'use strict';
  const VIEWPORT_CENTER_X = 468;
  const VIEWPORT_CENTER_Y = 560;
  const CAMERA_SPAN_SECONDS = 7.5;
  const CAR_SPAN_SECONDS = 7.1;
  const DEFAULT_LAND =
    '0,140 300,80 520,160 480,420 180,520 0,460;520,160 1080,120 1080,980 760,1040 620,760 700,440;0,460 180,520 380,720 300,1040 0,1040';
  const DEFAULT_ROADS =
    '0,260 1080,300;0,520 1080,480;0,760 1080,820;180,0 260,1080;520,0 470,1080;820,0 880,1080;120,400 420,420 720,380 1000,360;300,180 340,540 420,880;620,220 700,580 780,900';
  const DEFAULT_ROUTE = '260,760 360,680 460,610 560,530 650,450 700,380';
  const DEFAULT_PINS = 'مبدأ;260;760|مقصد;700;380|ایستگاه;500;590';
  const DEFAULT_HEXAGONS = '360;460;100|600;560;120|640;400;90';
  function clamp01(value) {
    return Math.max(0, Math.min(1, value));
  }
  function clamp(value, minimum, maximum) {
    return Math.max(minimum, Math.min(maximum, value));
  }
  function lerp(from, to, progress) {
    return from + (to - from) * progress;
  }
  function easeInOutCubic(value) {
    return value < 0.5 ? 4 * value * value * value : 1 - Math.pow(-2 * value + 2, 3) / 2;
  }
  function finiteNumber(rawValue, fallback) {
    const numericValue = typeof rawValue === 'number' ? rawValue : Number(rawValue);
    return Number.isFinite(numericValue) ? numericValue : fallback;
  }
  function dataString(rawValue, fallback) {
    return typeof rawValue === 'string' && rawValue.trim() !== '' ? rawValue : fallback;
  }
  function parsePoints(text) {
    const points = [];
    for (const pair of String(text).trim().split(/\s+/)) {
      if (pair === '') {
        continue;
      }
      const coordinates = pair.split(',');
      const x = Number(coordinates[0]);
      const y = Number(coordinates[1]);
      if (Number.isFinite(x) && Number.isFinite(y)) {
        points.push({ x: x, y: y });
      }
    }
    return points;
  }
  function pathDataOf(text, closeEach) {
    const segments = [];
    for (const chunk of String(text).split(';')) {
      const points = parsePoints(chunk);
      if (points.length === 0) {
        continue;
      }
      const commands = points.map((point, index) => {
        return (index === 0 ? 'M ' : 'L ') + String(point.x) + ' ' + String(point.y);
      });
      segments.push(commands.join(' ') + (closeEach ? ' Z' : ''));
    }
    return segments.join(' ');
  }
  function parsePins(text) {
    const pins = [];
    for (const entry of String(text).split('|')) {
      const parts = entry.split(';');
      const label = String(parts[0] ?? '').trim();
      const x = Number(parts[1]);
      const y = Number(parts[2]);
      if (label !== '' && Number.isFinite(x) && Number.isFinite(y)) {
        pins.push({ label: label, x: x, y: y });
      }
    }
    return pins;
  }
  function parseHexagons(text) {
    const hexagons = [];
    for (const entry of String(text).split('|')) {
      const parts = entry.split(';');
      const x = Number(parts[0]);
      const y = Number(parts[1]);
      const radius = Number(parts[2]);
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(radius) && radius > 0) {
        hexagons.push({ x: x, y: y, radius: radius });
      }
    }
    return hexagons;
  }
  // Bidi isolation for embedded Latin runs: each run in a cue-bound or
  // parsed label gets Unicode FSI/PDI marks at seek time, stripping
  // existing marks first so repeated seeks never double-wrap.
  function isolateLatinRuns(text) {
    return String(text)
      .replace(/[\u2068\u2069]/g, '')
      .replace(/[A-Za-z][A-Za-z0-9._%+\/-]*/g, '\u2068$&\u2069');
  }
  function prepareMap(rawConfig) {
    const config = rawConfig ?? {};
    const landData = dataString(config.land, DEFAULT_LAND);
    const roadsData = dataString(config.roads, DEFAULT_ROADS);
    const routeData = dataString(config.route, DEFAULT_ROUTE);
    const pinsData = dataString(config.pins, DEFAULT_PINS);
    const hexagonsData = dataString(config.hexagons, DEFAULT_HEXAGONS);
    const rawTheme = config.theme;
    const theme = rawTheme === 'day' || rawTheme === 'night' ? rawTheme : 'night';
    const routeParsed = parsePoints(routeData.replace(/;/g, ' '));
    const routePoints =
      routeParsed.length >= 2 ? routeParsed : parsePoints(DEFAULT_ROUTE.replace(/;/g, ' '));
    const routeLengths = [];
    let routeTotalLength = 0;
    for (let index = 1; index < routePoints.length; index += 1) {
      const previous = routePoints[index - 1];
      const current = routePoints[index];
      const length = Math.hypot(current.x - previous.x, current.y - previous.y);
      routeLengths.push(length);
      routeTotalLength += length;
    }
    return {
      landPath: pathDataOf(landData, true) || pathDataOf(DEFAULT_LAND, true),
      roadsPath: pathDataOf(roadsData, false) || pathDataOf(DEFAULT_ROADS, false),
      routePath: pathDataOf(routeData, false),
      routePoints: routePoints,
      routeLengths: routeLengths,
      routeTotalLength: routeTotalLength,
      pins: parsePins(pinsData),
      hexagons: parseHexagons(hexagonsData),
      theme: theme,
      cameraFromX: finiteNumber(config.cameraFromX, 520),
      cameraFromY: finiteNumber(config.cameraFromY, 620),
      cameraFromZoom: clamp(finiteNumber(config.cameraFromZoom, 0.95), 0.5, 2.5),
      cameraToX: finiteNumber(config.cameraToX, 590),
      cameraToY: finiteNumber(config.cameraToY, 500),
      cameraToZoom: clamp(finiteNumber(config.cameraToZoom, 1.02), 0.5, 2.5),
      carFrom: clamp(finiteNumber(config.carFrom, 8), 0, 100),
      carTo: clamp(finiteNumber(config.carTo, 92), 0, 100),
      carOffset: clamp(finiteNumber(config.carOffset, 14), 0, 100),
      carCount: clamp(Math.round(finiteNumber(config.carCount, 2)), 1, 3),
    };
  }
  function applyStaticMapData(doc, scene) {
    const rootElement = doc.getElementById('map-route-root');
    if (rootElement) {
      rootElement.setAttribute('data-theme', scene.theme);
    }
    const landElement = doc.getElementById('map-route-land');
    if (landElement) {
      landElement.setAttribute('d', scene.landPath);
    }
    const roadsElement = doc.getElementById('map-route-roads');
    if (roadsElement) {
      roadsElement.setAttribute('d', scene.roadsPath);
    }
    const routeElement = doc.getElementById('map-route-route');
    if (routeElement) {
      routeElement.setAttribute('d', scene.routePath);
    }
    for (let index = 0; index < 3; index += 1) {
      const polygon = doc.getElementById('map-route-hex-' + String(index));
      if (!polygon) {
        continue;
      }
      const hexagon = scene.hexagons[index];
      if (!hexagon) {
        polygon.setAttribute('points', '');
        polygon.style.opacity = '0';
        continue;
      }
      const vertices = [];
      for (let vertex = 0; vertex < 6; vertex += 1) {
        const angle = ((-90 + vertex * 60) * Math.PI) / 180;
        const x = hexagon.x + hexagon.radius * Math.cos(angle);
        const y = hexagon.y + hexagon.radius * Math.sin(angle);
        vertices.push(x.toFixed(1) + ',' + y.toFixed(1));
      }
      polygon.setAttribute('points', vertices.join(' '));
      polygon.style.opacity = '1';
    }
    for (let index = 0; index < 4; index += 1) {
      const pinElement = doc.getElementById('map-route-pin-' + String(index));
      if (!pinElement) {
        continue;
      }
      const pin = scene.pins[index];
      if (!pin) {
        pinElement.style.opacity = '0';
        continue;
      }
      pinElement.style.opacity = '1';
      pinElement.style.transform = 'translate(' + String(pin.x) + 'px, ' + String(pin.y) + 'px)';
      const labelElement = doc.getElementById('map-route-pin-' + String(index) + '-label');
      if (labelElement) {
        labelElement.textContent = isolateLatinRuns(pin.label);
      }
    }
  }
  function isolateBoundTextRuns(doc) {
    const boundElements = doc.querySelectorAll('[data-var-text]');
    boundElements.forEach((element) => {
      element.textContent = isolateLatinRuns(element.textContent ?? '');
    });
  }
  function applyCamera(doc, scene, timeSeconds) {
    const worldElement = doc.getElementById('map-route-world');
    if (!worldElement) {
      return;
    }
    const cameraProgress = easeInOutCubic(clamp01((timeSeconds - 0.2) / CAMERA_SPAN_SECONDS));
    const centreX = lerp(scene.cameraFromX, scene.cameraToX, cameraProgress);
    const centreY = lerp(scene.cameraFromY, scene.cameraToY, cameraProgress);
    const zoom = lerp(scene.cameraFromZoom, scene.cameraToZoom, cameraProgress);
    const translateX = VIEWPORT_CENTER_X - centreX * zoom;
    const translateY = VIEWPORT_CENTER_Y - centreY * zoom;
    // Full precision keeps per-frame camera velocity continuous; a fixed
    // rounding shortens the computed move into visible steps.
    worldElement.style.transform =
      'translate(' +
      String(translateX) +
      'px, ' +
      String(translateY) +
      'px) scale(' +
      String(zoom) +
      ')';
  }
  function pointOnRoute(scene, percent) {
    if (scene.routePoints.length === 0) {
      return { x: 540, y: 540, angle: 0 };
    }
    const firstPoint = scene.routePoints[0];
    if (scene.routePoints.length === 1 || scene.routeTotalLength <= 0) {
      return { x: firstPoint.x, y: firstPoint.y, angle: 0 };
    }
    let remaining = (clamp(percent, 0, 100) / 100) * scene.routeTotalLength;
    for (let index = 0; index < scene.routeLengths.length; index += 1) {
      const segmentLength = scene.routeLengths[index];
      const startPoint = scene.routePoints[index];
      const endPoint = scene.routePoints[index + 1];
      if (remaining <= segmentLength || index === scene.routeLengths.length - 1) {
        const segmentProgress = segmentLength > 0 ? clamp01(remaining / segmentLength) : 0;
        return {
          x: lerp(startPoint.x, endPoint.x, segmentProgress),
          y: lerp(startPoint.y, endPoint.y, segmentProgress),
          angle: (Math.atan2(endPoint.y - startPoint.y, endPoint.x - startPoint.x) * 180) / Math.PI,
        };
      }
      remaining -= segmentLength;
    }
    const lastPoint = scene.routePoints[scene.routePoints.length - 1];
    return { x: lastPoint.x, y: lastPoint.y, angle: 0 };
  }
  function applyCars(doc, scene, timeSeconds) {
    const carProgress = easeInOutCubic(clamp01((timeSeconds - 0.4) / CAR_SPAN_SECONDS));
    const minimumPercent = Math.min(scene.carFrom, scene.carTo);
    const maximumPercent = Math.max(scene.carFrom, scene.carTo);
    const bandPercent = maximumPercent - minimumPercent;
    // Give every car its own travel range inside the [carFrom, carTo]
    // band so successive cars keep the carOffset gap for the whole move.
    // Sharing one range and clamping the offset would park the lead car
    // at the band end early and merge both cars onto one transform.
    // The offset span is capped at the band width so an oversized gap
    // spreads stationary cars across the band instead of reversing travel.
    const requestedOffsetSpan = Math.max(0, scene.carCount - 1) * scene.carOffset;
    const offsetSpan = Math.min(requestedOffsetSpan, bandPercent);
    const effectiveOffset = scene.carCount > 1 ? offsetSpan / (scene.carCount - 1) : 0;
    const travelPercent = bandPercent - offsetSpan;
    const isForward = scene.carTo >= scene.carFrom;
    for (let index = 0; index < 3; index += 1) {
      const carElement = doc.getElementById('map-route-car-' + String(index));
      if (!carElement) {
        continue;
      }
      if (index >= scene.carCount) {
        carElement.style.opacity = '0';
        continue;
      }
      carElement.style.opacity = '1';
      const startPercent = isForward
        ? minimumPercent + index * effectiveOffset
        : maximumPercent - offsetSpan + index * effectiveOffset;
      const endPercent = isForward ? startPercent + travelPercent : startPercent - travelPercent;
      const routePercent = clamp(
        lerp(startPercent, endPercent, carProgress),
        minimumPercent,
        maximumPercent,
      );
      const point = pointOnRoute(scene, routePercent);
      carElement.style.transform =
        'translate(' +
        (point.x - 15).toFixed(2) +
        'px, ' +
        (point.y - 9).toFixed(2) +
        'px) rotate(' +
        point.angle.toFixed(2) +
        'deg)';
    }
  }
  function applyFrame(doc, scene, timeSeconds) {
    isolateBoundTextRuns(doc);
    applyStaticMapData(doc, scene);
    applyCamera(doc, scene, timeSeconds);
    applyCars(doc, scene, timeSeconds);
  }
  window.MapRouteEngine = { prepareMap: prepareMap, applyFrame: applyFrame };
})();

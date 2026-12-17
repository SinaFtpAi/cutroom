/**
 * Browser-side snapshot extractor source for the `cutwright check` page
 * audits (task P7.01). The script runs inside the page after seeking to
 * one frame and returns plain JSON matching {@link PageSnapshot}: the
 * visible text-bearing elements with boxes, overflow, computed colour
 * and caption runs, plus every declared font and its load status.
 *
 * It is kept as a string because the browser page has no TypeScript
 * runtime and qa's tsconfig carries no DOM library; the Node side
 * parses the returned JSON at the boundary (`snapshot-parse.ts`).
 */

/**
 * Returns the JavaScript source of one self-contained browser
 * snapshot function expression. The returned function takes
 * `(frame, pageLabel)` and returns the snapshot object.
 *
 * @returns JavaScript source text, ready for a `Runtime.evaluate` expression.
 */
export function pageExtractorSource(): string {
  return `(function (frame, pageLabel) {
    function selectorFor(element) {
      if (element.id) {
        return '#' + CSS.escape(element.id);
      }
      var parts = [];
      var current = element;
      while (current && current.nodeType === 1 && current !== document.body) {
        var tag = current.tagName.toLowerCase();
        var classes = Array.prototype.slice.call(current.classList).filter(function (name) {
          return /^[a-zA-Z0-9_-]+$/.test(name);
        }).slice(0, 2);
        var part = tag + (classes.length ? '.' + classes.join('.') : '');
        var parent = current.parentElement;
        if (parent) {
          var siblings = Array.prototype.filter.call(parent.children, function (child) {
            return child.tagName === current.tagName;
          });
          if (siblings.length > 1) {
            part += ':nth-of-type(' + String(siblings.indexOf(current) + 1) + ')';
          }
        }
        parts.unshift(part);
        current = parent;
      }
      return parts.join(' > ') || 'body';
    }
    function parseColor(value) {
      var match = /^rgba?\\(\\s*(\\d+(?:\\.\\d+)?)\\s*,\\s*(\\d+(?:\\.\\d+)?)\\s*,\\s*(\\d+(?:\\.\\d+)?)(?:\\s*,\\s*(\\d+(?:\\.\\d+)?))?\\s*\\)$/i.exec(value || '');
      if (!match) {
        return { r: 0, g: 0, b: 0, a: 0 };
      }
      return {
        r: Number(match[1]),
        g: Number(match[2]),
        b: Number(match[3]),
        a: match[4] === undefined ? 1 : Number(match[4]),
      };
    }
    function composite(top, bottom) {
      var alpha = top.a;
      return {
        r: top.r * alpha + bottom.r * (1 - alpha),
        g: top.g * alpha + bottom.g * (1 - alpha),
        b: top.b * alpha + bottom.b * (1 - alpha),
        a: 1,
      };
    }
    function rgbString(color) {
      return 'rgb(' + String(Math.round(color.r)) + ', ' + String(Math.round(color.g)) + ', ' + String(Math.round(color.b)) + ')';
    }
    function effectiveBackground(element) {
      var layers = [];
      var node = element;
      while (node && node.nodeType === 1) {
        var bg = parseColor(getComputedStyle(node).backgroundColor);
        if (bg.a > 0) {
          layers.push(bg);
        }
        node = node.parentElement;
      }
      var baseAttribute = document.body.getAttribute('data-audit-background') || '#000000';
      var base = parseColor(baseAttribute);
      if (base.a === 0) {
        base = { r: 0, g: 0, b: 0, a: 1 };
      }
      var result = { r: base.r, g: base.g, b: base.b, a: 1 };
      for (var index = layers.length - 1; index >= 0; index -= 1) {
        result = composite(layers[index], result);
      }
      return result;
    }
    function directText(element) {
      var text = '';
      for (var index = 0; index < element.childNodes.length; index += 1) {
        var child = element.childNodes[index];
        if (child.nodeType === 3) {
          text += child.textContent || '';
        }
      }
      return text.replace(/\\s+/g, ' ').trim();
    }
    function isVisibleElement(element) {
      var node = element;
      while (node && node.nodeType === 1) {
        var nodeStyle = getComputedStyle(node);
        if (
          nodeStyle.display === 'none' ||
          nodeStyle.visibility === 'hidden' ||
          nodeStyle.visibility === 'collapse' ||
          Number(nodeStyle.opacity) === 0
        ) {
          return false;
        }
        node = node.parentElement;
      }
      return true;
    }
    function textRectsOf(element, includeDescendants) {
      var rects = [];
      var range = document.createRange();
      function addTextNode(textNode) {
        var content = textNode.textContent || '';
        if (content.trim() === '') {
          return;
        }
        var parent = textNode.parentElement;
        if (parent && !isVisibleElement(parent)) {
          return;
        }
        range.selectNodeContents(textNode);
        var measured = range.getClientRects();
        for (var index = 0; index < measured.length; index += 1) {
          var rect = measured[index];
          if (rect.width > 0 && rect.height > 0) {
            rects.push(rect);
          }
        }
      }
      function walk(node) {
        for (var index = 0; index < node.childNodes.length; index += 1) {
          var child = node.childNodes[index];
          if (child.nodeType === 3) {
            addTextNode(child);
          } else if (includeDescendants && child.nodeType === 1) {
            walk(child);
          }
        }
      }
      walk(element);
      return rects;
    }
    function textOverflow(element, style, includeDescendants) {
      var box = element.getBoundingClientRect();
      var rects = textRectsOf(element, includeDescendants);
      if (rects.length === 0) {
        return { x: 0, y: 0 };
      }
      var minLeft = box.right;
      var maxRight = box.left;
      var centers = [];
      var maxRectHeight = 0;
      for (var index = 0; index < rects.length; index += 1) {
        var rect = rects[index];
        minLeft = Math.min(minLeft, rect.left);
        maxRight = Math.max(maxRight, rect.right);
        centers.push(rect.top + rect.height / 2);
        maxRectHeight = Math.max(maxRectHeight, rect.height);
      }
      var tolerance = 1;
      var overflowX = Math.max(0, Math.max(box.left - minLeft, maxRight - box.right));
      // Text ink can overhang a tight line-height box without the text
      // layout overflowing. Measure vertical overflow from line boxes
      // using the computed line height instead of glyph rect heights.
      var fontSize = Number.parseFloat(style.fontSize) || 0;
      var lineHeightValue = Number.parseFloat(style.lineHeight);
      var lineHeight =
        Number.isFinite(lineHeightValue) && lineHeightValue > 0
          ? lineHeightValue
          : maxRectHeight > 0
            ? maxRectHeight
            : fontSize * 1.2;
      centers.sort(function (left, right) { return left - right; });
      var lines = [];
      for (var centerIndex = 0; centerIndex < centers.length; centerIndex += 1) {
        var center = centers[centerIndex];
        var lastIndex = lines.length - 1;
        if (lastIndex >= 0 && Math.abs(center - lines[lastIndex]) <= lineHeight * 0.6) {
          lines[lastIndex] = (lines[lastIndex] + center) / 2;
        } else {
          lines.push(center);
        }
      }
      var top = Math.min.apply(null, lines) - lineHeight / 2;
      var bottom = Math.max.apply(null, lines) + lineHeight / 2;
      var overflowY = Math.max(0, Math.max(box.top - top, bottom - box.bottom));
      return {
        x: overflowX > tolerance ? overflowX : 0,
        y: overflowY > tolerance ? overflowY : 0,
      };
    }
    function directionOf(element) {
      var explicit = element.getAttribute('dir');
      if (explicit === 'ltr' || explicit === 'rtl') {
        return explicit;
      }
      return getComputedStyle(element).direction === 'rtl' ? 'rtl' : 'ltr';
    }
    function hasClassToken(element, tokens) {
      for (var index = 0; index < tokens.length; index += 1) {
        if (element.classList.contains(tokens[index])) {
          return true;
        }
      }
      return false;
    }
    function classFramingRole(element) {
      if (hasClassToken(element, ['panel', 'card'])) {
        return 'panel';
      }
      if (hasClassToken(element, ['band', 'shade', 'scrim'])) {
        return 'band';
      }
      if (hasClassToken(element, ['shape'])) {
        return 'shape';
      }
      return null;
    }
    function isLabelChip(element) {
      var classes = element.classList;
      for (var index = 0; index < classes.length; index += 1) {
        var token = classes[index];
        if (token === 'label' || /-label$/.test(token)) {
          return true;
        }
      }
      return false;
    }
    function panelAncestorSelector(element) {
      var current = element.parentElement;
      while (current && current !== document.body) {
        if (hasClassToken(current, ['panel', 'card'])) {
          return selectorFor(current);
        }
        current = current.parentElement;
      }
      return null;
    }
    function insidePanel(element) {
      return panelAncestorSelector(element) !== null;
    }
    function collectRuns(line) {
      var runs = [];
      function walk(node, inheritedDir) {
        if (node.nodeType === 3) {
          var content = node.textContent || '';
          if (content === '') {
            return;
          }
          var range = document.createRange();
          range.selectNodeContents(node);
          var measuredRects = [];
          var measured = range.getClientRects();
          for (var rectIndex = 0; rectIndex < measured.length; rectIndex += 1) {
            var measuredRect = measured[rectIndex];
            if (measuredRect.width > 0 && measuredRect.height > 0) {
              measuredRects.push(measuredRect);
            }
          }
          if (measuredRects.length === 0) {
            var fallback = range.getBoundingClientRect();
            measuredRects.push(fallback);
          }
          // A wrapped text node returns one rect per line fragment. Keep the
          // first line's top and left edge so a later line's x reset cannot
          // read as a visual-order defect; the audit groups runs by lineY.
          var firstLineTop = measuredRects[0].top;
          var topTolerance = Math.max(1, measuredRects[0].height / 2);
          for (var topIndex = 1; topIndex < measuredRects.length; topIndex += 1) {
            if (measuredRects[topIndex].top < firstLineTop) {
              firstLineTop = measuredRects[topIndex].top;
            }
          }
          var firstLineLeft = Infinity;
          for (var lineIndex = 0; lineIndex < measuredRects.length; lineIndex += 1) {
            var lineRect = measuredRects[lineIndex];
            if (
              Math.abs(lineRect.top - firstLineTop) <= topTolerance &&
              lineRect.left < firstLineLeft
            ) {
              firstLineLeft = lineRect.left;
            }
          }
          runs.push({
            text: content,
            dir: inheritedDir,
            x: firstLineLeft === Infinity ? measuredRects[0].left : firstLineLeft,
            lineY: firstLineTop,
          });
          return;
        }
        if (node.nodeType !== 1) {
          return;
        }
        if (node.tagName === 'BR') {
          return;
        }
        var style = getComputedStyle(node);
        if (style.display === 'none' || style.visibility === 'hidden') {
          return;
        }
        var dir = null;
        var attrDir = node.getAttribute('dir');
        if (attrDir === 'ltr' || attrDir === 'rtl') {
          dir = attrDir;
        } else if (node.hasAttribute('dir')) {
          dir = style.direction === 'rtl' ? 'rtl' : 'ltr';
        } else if (style.unicodeBidi === 'isolate' || style.unicodeBidi === 'isolate-override') {
          dir = style.direction === 'rtl' ? 'rtl' : 'ltr';
        }
        var nextDir = dir || inheritedDir;
        for (var index = 0; index < node.childNodes.length; index += 1) {
          walk(node.childNodes[index], nextDir);
        }
      }
      var lineDir = directionOf(line);
      for (var index = 0; index < line.childNodes.length; index += 1) {
        walk(line.childNodes[index], lineDir);
      }
      return runs;
    }
    function declaredFonts() {
      var fonts = [];
      document.fonts.forEach(function (face) {
        fonts.push({
          family: face.family.replace(/^['"]|['"]$/g, ''),
          weight: face.weight,
          status: face.status,
        });
      });
      var elements = document.body ? document.body.querySelectorAll('*') : [];
      for (var index = 0; index < fonts.length; index += 1) {
        var entry = fonts[index];
        for (var elementIndex = 0; elementIndex < elements.length; elementIndex += 1) {
          var element = elements[elementIndex];
          var family = getComputedStyle(element).fontFamily.split(',')[0].replace(/['"]/g, '').trim();
          if (family === entry.family) {
            entry.selector = selectorFor(element);
            break;
          }
        }
      }
      return fonts;
    }
    var elements = [];
    var captionSelector = '.caption-line, .caption-box, [data-caption-box], [data-caption-line]';
    var nodes = document.body ? document.body.querySelectorAll('*') : [];
    for (var index = 0; index < nodes.length; index += 1) {
      var element = nodes[index];
      var tag = element.tagName.toLowerCase();
      if (tag === 'script' || tag === 'style' || tag === 'template' || tag === 'noscript') {
        continue;
      }
      var style = getComputedStyle(element);
      if (!isVisibleElement(element)) {
        continue;
      }
      var box = element.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0) {
        continue;
      }
      var captionRoot = element.closest(captionSelector);
      var isCaptionLine = element.matches('.caption-line, [data-caption-line]');
      var isCaptionRoot = element.matches(captionSelector);
      var isCaption = captionRoot !== null;
      var text = isCaptionLine
        ? (element.textContent || '').replace(/\\s+/g, ' ').trim()
        : directText(element);
      var classRole = classFramingRole(element);
      if (text === '' && !isCaptionRoot && classRole === null) {
        continue;
      }
      var background = effectiveBackground(element);
      var overflow = textOverflow(element, style, isCaptionRoot);
      var entry = {
        selector: selectorFor(element),
        text: text,
        rect: { x: box.left, y: box.top, width: box.width, height: box.height },
        overflowX: overflow.x,
        overflowY: overflow.y,
        style: {
          color: style.color,
          background: rgbString(background),
          fontSizePx: Number.parseFloat(style.fontSize) || 0,
          fontWeight: Number(style.fontWeight) || 400,
          fontFamily: style.fontFamily.split(',')[0].replace(/['"]/g, '').trim(),
          direction: style.direction === 'rtl' ? 'rtl' : 'ltr',
          unicodeBidi: style.unicodeBidi,
        },
        isCaption: isCaption,
      };
      if (isCaption && captionRoot !== null) {
        entry.captionBoxId = selectorFor(captionRoot);
      }
      if (isCaptionLine) {
        entry.runs = collectRuns(element);
      }
      var framingRole = element.getAttribute('data-framing-role');
      if (
        framingRole !== 'label' &&
        framingRole !== 'panel' &&
        framingRole !== 'shape' &&
        framingRole !== 'band'
      ) {
        // Existing production blocks carry semantic classes rather than
        // audit attributes. Derive the role from them so a real layer
        // page is audited without adding fixtures-only markup.
        if (classRole === 'panel') {
          // A card is always a panel even when its text lives in child
          // spans, so directText is empty. A bare empty panel keeps its
          // shape role so decorative panel boxes are not size-audited.
          framingRole =
            hasClassToken(element, ['card']) || text !== '' ? 'panel' : 'shape';
        } else if (classRole === 'band' || classRole === 'shape') {
          framingRole = classRole;
        } else if (isLabelChip(element)) {
          framingRole = 'label';
        } else if (
          text !== '' &&
          !isCaption &&
          !hasClassToken(element, ['caption', 'track', 'fill'])
        ) {
          framingRole = insidePanel(element) ? 'panel' : 'label';
        } else {
          framingRole = null;
        }
      }
      if (framingRole !== null) {
        entry.framingRole = framingRole;
        if (framingRole === 'label') {
          var panelAncestor = panelAncestorSelector(element);
          if (panelAncestor !== null) {
            entry.parentPanelSelector = panelAncestor;
          }
        }
      }
      var matteAlphaAttr = element.getAttribute('data-matte-alpha');
      if (matteAlphaAttr !== null) {
        var matteAlpha = Number(matteAlphaAttr);
        if (Number.isFinite(matteAlpha)) {
          entry.matteAlphaFraction = matteAlpha;
        }
      }
      elements.push(entry);
    }
    var bodyStyle = document.body ? getComputedStyle(document.body) : null;
    var root = document.querySelector('[data-width][data-height]');
    var framing = window.__CUTWRIGHT_FRAMING__;
    if (framing === null || typeof framing !== 'object' || Array.isArray(framing)) {
      framing = undefined;
    }
    return {
      page: pageLabel,
      frame: frame,
      width: root ? Number(root.getAttribute('data-width')) : window.innerWidth,
      height: root ? Number(root.getAttribute('data-height')) : window.innerHeight,
      elements: elements,
      fonts: declaredFonts(),
      ...(framing === undefined ? {} : { framing: framing }),
    };
  })`;
}

/**
 * Expression that seeks a layer page to one frame and returns the
 * page snapshot. `window.seek` is the Cutwright runtime contract; a
 * plain fixture page without it simply skims at its static state.
 *
 * @param frame - Timeline frame to seek to.
 * @param pageLabel - Label recorded in findings and snapshots.
 * @returns JavaScript async IIFE expression.
 */
export function snapshotExpression(frame: number, pageLabel: string): string {
  return `(async function () {
    var cutwright = window.__CUTWRIGHT__ || null;
    var fps = cutwright && typeof cutwright.fps === 'number' && cutwright.fps > 0 ? cutwright.fps : 30;
    var timeSeconds = ${String(frame)} / fps;
    var player = window.__player || null;
    if (player && typeof player.pause === 'function') {
      player.pause();
    }
    if (player && typeof player.renderSeek === 'function') {
      player.renderSeek(timeSeconds);
    } else if (player && typeof player.seek === 'function') {
      await player.seek(timeSeconds);
    }
    if (typeof window.seek === 'function') {
      window.seek(${String(frame)});
    }
    if (typeof window.__hfWaitForSeekCompletion === 'function') {
      await window.__hfWaitForSeekCompletion();
    }
    if (typeof window.__CUTWRIGHT_APPLY_FRAMING__ === 'function') {
      window.__CUTWRIGHT_APPLY_FRAMING__(${String(frame)});
    }
    await new Promise(function (resolve) {
      requestAnimationFrame(function () { requestAnimationFrame(resolve); });
    });
    await document.fonts.ready;
    return ${pageExtractorSource()}(${String(frame)}, ${JSON.stringify(pageLabel)});
  })()`;
}

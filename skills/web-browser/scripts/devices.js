export const DEVICE_PRESETS = {
  "iphone-se": {
    title: "iPhone SE",
    width: 375,
    height: 667,
    deviceScaleFactor: 2,
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
    platform: "iPhone",
  },
  "iphone-14": {
    title: "iPhone 14",
    width: 390,
    height: 844,
    deviceScaleFactor: 3,
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
    platform: "iPhone",
  },
  "pixel-7": {
    title: "Pixel 7",
    width: 412,
    height: 915,
    deviceScaleFactor: 2.625,
    userAgent:
      "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36",
    platform: "Android",
  },
  "galaxy-s20": {
    title: "Galaxy S20",
    width: 360,
    height: 800,
    deviceScaleFactor: 3,
    userAgent:
      "Mozilla/5.0 (Linux; Android 13; SM-G981B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36",
    platform: "Android",
  },
};

export function devicePreset(name, landscape) {
  if (!Object.hasOwn(DEVICE_PRESETS, name)) {
    throw new Error("Choose a device: " + Object.keys(DEVICE_PRESETS).join(", "));
  }
  return { ...DEVICE_PRESETS[name], landscape };
}

export async function applyDevicePreset(cdp, sessionId, preset) {
  const { landscape, userAgent, platform } = preset;
  const width = landscape ? preset.height : preset.width;
  const height = landscape ? preset.width : preset.height;

  await cdp.send(
    "Emulation.setDeviceMetricsOverride",
    {
      width,
      height,
      deviceScaleFactor: preset.deviceScaleFactor,
      mobile: true,
      screenOrientation: landscape
        ? { type: "landscapePrimary", angle: 90 }
        : { type: "portraitPrimary", angle: 0 },
    },
    sessionId,
  );

  await cdp.send(
    "Emulation.setTouchEmulationEnabled",
    { enabled: true, maxTouchPoints: 5 },
    sessionId,
  );

  await cdp.send("Emulation.setUserAgentOverride", { userAgent, platform }, sessionId);
}

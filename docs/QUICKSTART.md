# Quick start

For a **GL.iNet GL-AR300M16** (16 MB flash, the version without NAND). Any other model: do not install this.

## 1. Install (10 minutes, needs a network cable)

1. Download the file ending in `sysupgrade.bin` from the
   [latest release](https://github.com/AdelinPOA/gl-ar300m-openwrt-tailscale/releases/latest).
2. Connect your laptop to the router's **LAN** port. Unplug everything else, including the USB power.
3. Give the laptop's network port the address `192.168.1.2`, netmask `255.255.255.0`.
4. Hold the **reset** button, plug in the power, and release the button after 5 flashes of the light.
5. Open <http://192.168.1.1>, choose the file, and start the update. Do not unplug the router for 5 minutes.
6. Set the laptop's network port back to automatic.

This is the router's built-in recovery page. It also works when nothing else does, so you can always go
back to the original GL.iNet firmware the same way.

If the page refuses the file or the router keeps coming back to it, its boot loader is old: see the
[OpenWrt page for this model](https://openwrt.org/toh/gl.inet/gl-ar300m).

## 2. First setup (from a phone or laptop)

1. Connect to the Wi-Fi **AR300M-xxxx**, password `goodlife`.
2. Open <http://192.168.8.1>. The browser warns about the certificate; that is normal for a router. Continue.
3. Choose a router password, a Wi-Fi name and password, and the country you are in.
4. Connect to your new Wi-Fi and sign in with the router password.

Do this right after installing, not in a public place: until you set a password, anybody who knows `goodlife`
(it is printed on every GL.iNet router) can open the router. The setup Wi-Fi switches off after 15 minutes if you
do not finish. Restart the router to get it back.

## 3. Every day

The first page says what is going on and offers the next step.

| You want to | Do this |
|---|---|
| Use hotel Wi-Fi | **Choose a Wi-Fi**, pick it, type its password. It is remembered. |
| Pass a hotel sign-in page | **Open sign-in page**, sign in, come back. Do this on a device that is online only through the router. All your devices are then online. |
| Use Tailscale | **VPN** → **Tailscale** → **Turn on** or **Sign in**, then open the sign-in page it shows. |
| Change the Wi-Fi name or password | **Wi-Fi** → **Name and password**. Then connect your devices again. |
| Work on a machine, you know your address | **Line** → type it under **Connect with an address** → **Connect**. The router first checks that nobody else uses it. |
| Work on a saved line | **Line** → **Connect** next to its name. The line cable goes into **WAN**, never into LAN. |
| Find a free address on a machine | **Line** → **Find a free address**, press a free one, then **Connect**. |
| Reach your home network | **VPN** → **Reach your home network**. |
| Switch without a phone | Slide the switch on the side to the right for the last line or machine, to the left for Travel. Unplug the line cable before you go back to Travel. |
| Get a line from a colleague | **Line** → **File from a colleague**, choose the file they sent (they press **Share** next to the line). |
| Update | The first page says when a new version is available: press **Show**, then **Install**. Settings are kept. |
| Ask for help | **Router** → **Support report** → **Download support report**. Passwords, keys and customer names are removed; read it before you send it. |

## Good to know

- **TURBO RF** (under **Wi-Fi**) raises the transmit power above the legal limit in most countries, including the EU. Leave it off
  unless you know you may use it.
- The router and the hotel Wi-Fi share one radio, so expect about half the speed on Wi-Fi. A cable to the
  laptop is faster.
- Updates come only from this project. If the router says that a release is **not signed** or its **signature is
  wrong**, nothing was installed: tell the person who maintains the firmware.
- An update takes about 3 minutes. Do not unplug the router during that time, and do it before a job, not during one.
- Forgot the router password? Do the recovery from step 1 again. It erases everything.

"""Lease one iOS simulator through the farm and exercise Mobile Safari with stock Selenium."""
import sys
from selenium.webdriver.common.by import By
from remote_chrome import ExampleError, remote_session, save_screenshot, settings


def smoke(config):
    if config.version:
        raise ExampleError("Omit BROWSER_VERSION for the configured iOS simulator.")
    with remote_session(config, ios_safari=True) as safari:
        if safari.capabilities.get("platformName", "").lower() != "ios" or safari.capabilities.get("browserName", "").lower() != "safari":
            raise ExampleError("The farm returned an unexpected browser.")
        safari.get("about:blank")
        safari.execute_script("""
            document.title = 'Farm Safari';
            document.body.innerHTML = '<input id="query"><button id="submit">OK</button><output></output>';
            document.querySelector('button').onclick = () => {
                document.querySelector('output').textContent = document.querySelector('input').value;
            };
        """)
        safari.find_element(By.CSS_SELECTOR, "#query").send_keys("iOS smoke")
        safari.find_element(By.CSS_SELECTOR, "#submit").click()
        if safari.title != "Farm Safari" or safari.find_element(By.CSS_SELECTOR, "output").text != "iOS smoke":
            raise ExampleError("Safari form assertion failed.")
        if config.target:
            safari.get(config.target)
            if config.title is not None and safari.title != config.title:
                raise ExampleError("Page title assertion failed.")
            if config.selector:
                safari.find_element(By.CSS_SELECTOR, config.selector)
        if config.screenshot:
            png = safari.get_screenshot_as_png()
            if not (8 < len(png) <= 6 * 1024 * 1024 and png.startswith(bytes.fromhex("89504e470d0a1a0a"))):
                raise ExampleError("Invalid screenshot response.")
            save_screenshot(config.screenshot, png)


if __name__ == "__main__":
    try:
        smoke(settings(require_target=False))
    except ExampleError as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
    except Exception:
        print("Safari smoke failed. Check the owned lease in the farm.", file=sys.stderr)
        sys.exit(1)
    print("Safari form test passed and the driver session was closed.")

include $(TOPDIR)/rules.mk

PKG_NAME:=ar300m-guard
PKG_VERSION:=2.1.0
PKG_RELEASE:=4
PKG_LICENSE:=MIT

include $(INCLUDE_DIR)/package.mk

define Package/ar300m-guard
  SECTION:=utils
  CATEGORY:=Utilities
  DEPENDS:=+libubus +libubox
  TITLE:=Native C libubus control-plane guard, LED telemetry, and Tailscale watchdog for GL-AR300M
endef

define Build/Prepare
	mkdir -p $(PKG_BUILD_DIR)
	$(CP) ./src/* $(PKG_BUILD_DIR)/
endef

define Build/Compile
	$(TARGET_CC) $(TARGET_CFLAGS) -Os -flto -DAR300M_USE_UBUS=1 -Wall -Wextra -Werror \
		$(PKG_BUILD_DIR)/ar300m-guard.c -o $(PKG_BUILD_DIR)/ar300m-guard \
		$(TARGET_LDFLAGS) -flto -lubus -lubox
endef

define Package/ar300m-guard/install
	$(INSTALL_DIR) $(1)/usr/sbin
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/ar300m-guard $(1)/usr/sbin/ar300m-guard
	$(INSTALL_DIR) $(1)/etc/init.d
	$(INSTALL_BIN) ./files/ar300m-guard.init $(1)/etc/init.d/ar300m-guard
endef

$(eval $(call BuildPackage,ar300m-guard))

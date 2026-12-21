/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

#import <AppKit/AppKit.h>
#include <node_api.h>
#include <objc/message.h>
#include <objc/runtime.h>

static bool GetDouble(id target, NSString *selectorName, double *value) {
	SEL selector = NSSelectorFromString(selectorName);
	if (target == nil || ![target respondsToSelector:selector]) {
		return false;
	}
	*value = ((double (*)(id, SEL))objc_msgSend)(target, selector);
	return true;
}

static id GetObject(id target, NSString *selectorName) {
	SEL selector = NSSelectorFromString(selectorName);
	if (target == nil || ![target respondsToSelector:selector]) {
		return nil;
	}
	return ((id (*)(id, SEL))objc_msgSend)(target, selector);
}

// Returns the window that contains the `NSView` whose pointer is in the given
// buffer, as `BrowserWindow.getNativeWindowHandle()` returns it.
static NSWindow *GetWindow(napi_env env, napi_value handle) {
	bool isBuffer = false;
	void *data = nullptr;
	size_t length = 0;
	if (napi_is_buffer(env, handle, &isBuffer) != napi_ok || !isBuffer ||
		napi_get_buffer_info(env, handle, &data, &length) != napi_ok || length < sizeof(void *)) {
		return nil;
	}

	NSView *view = *reinterpret_cast<NSView * __unsafe_unretained *>(data);
	return [view isKindOfClass:[NSView class]] ? view.window : nil;
}

static bool SetNumber(napi_env env, napi_value object, const char *name, double value) {
	napi_value number;
	return napi_create_double(env, value, &number) == napi_ok && napi_set_named_property(env, object, name, number) == napi_ok;
}

//#region Corner radii

// Reads the corner radii of the given window. There is no public API for them,
// so this asks `NSWindow` for its private `_cornerRadius`, the radius the window
// normally has, and `_cornerRadii`, the radius of each corner as macOS currently
// shapes it: on displays with rounded corners, a window's corner grows to match
// the display's as the window nears the display's corner. Returns `undefined`
// when macOS does not know them.
static napi_value GetWindowCornerRadii(napi_env env, napi_callback_info info) {
	size_t argc = 1;
	napi_value argv[1];
	napi_value undefined;
	napi_get_undefined(env, &undefined);
	if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 1) {
		return undefined;
	}

	@autoreleasepool {
		NSWindow *window = GetWindow(env, argv[0]);
		id cornerRadii = GetObject(window, @"_cornerRadii");

		double radius, bottomLeft, bottomRight;
		if (!GetDouble(window, @"_cornerRadius", &radius) || !GetDouble(cornerRadii, @"bottomLeft", &bottomLeft) || !GetDouble(cornerRadii, @"bottomRight", &bottomRight)) {
			return undefined;
		}

		napi_value result;
		if (napi_create_object(env, &result) != napi_ok ||
			!SetNumber(env, result, "radius", radius) ||
			!SetNumber(env, result, "bottomLeft", bottomLeft) ||
			!SetNumber(env, result, "bottomRight", bottomRight)) {
			return undefined;
		}
		return result;
	}
}

//#endregion

//#region Display cutout

// Returns the camera cutout at the top of the given display, in screen
// coordinates, or an empty rectangle when it has none. macOS describes the
// cutout by the areas of the menu bar beside it, which leave out the full height
// of the menu bar under the cutout, so the cutout is taken to reach that far down.
static NSRect GetCutout(NSScreen *screen) {
	if (screen == nil || ![screen respondsToSelector:@selector(auxiliaryTopLeftArea)]) {
		return NSZeroRect;
	}

	NSRect leftArea = screen.auxiliaryTopLeftArea;
	NSRect rightArea = screen.auxiliaryTopRightArea;
	if (NSIsEmptyRect(leftArea) || NSIsEmptyRect(rightArea) || NSMinX(rightArea) <= NSMaxX(leftArea)) {
		return NSZeroRect;
	}

	double bottom = MIN(NSMinY(leftArea), NSMinY(rightArea));
	return NSMakeRect(NSMaxX(leftArea), bottom, NSMinX(rightArea) - NSMaxX(leftArea), NSMaxY(screen.frame) - bottom);
}

// Returns whether the given cutout of the given display floats below the top
// edge of the display, like the Dynamic Island, rather than hanging from it,
// like a notch. macOS describes the outline of the display by the screen's
// private `bezelPath`, in which a floating cutout is a shape of its own.
static bool CutoutFloats(NSScreen *screen, NSRect cutout) {
	id bezelPath = GetObject(screen, @"bezelPath");
	if (![bezelPath isKindOfClass:[NSBezierPath class]]) {
		return false;
	}

	// The outline of the display starts at the screen's corner, which is the origin of its
	// coordinates, or the screen's place among the displays when it is not the main display
	NSBezierPath *path = bezelPath;
	NSRect frame = screen.frame;
	NSRect bounds = path.bounds;
	NSRect localCutout = NSOffsetRect(cutout, NSMinX(bounds) - NSMinX(frame), NSMinY(bounds) - NSMinY(frame));
	double top = NSMinY(bounds) + NSHeight(frame);

	// Each shape starts by moving to a point; the outline of the display comes first
	double minX = INFINITY, maxX = -INFINITY, maxY = -INFINITY;
	auto isFloatingCutout = [&]() {
		return minX >= NSMinX(localCutout) - 0.5 && maxX <= NSMaxX(localCutout) + 0.5 && maxY < top - 0.5;
	};
	for (NSInteger index = 0; index < path.elementCount; index++) {
		NSPoint points[3];
		NSBezierPathElement element = [path elementAtIndex:index associatedPoints:points];
		NSInteger pointCount = element == NSBezierPathElementCurveTo ? 3 : element == NSBezierPathElementClosePath ? 0 : 1;
		if (element == NSBezierPathElementMoveTo) {
			if (maxY > -INFINITY && isFloatingCutout()) {
				return true;
			}
			minX = INFINITY, maxX = -INFINITY, maxY = -INFINITY;
		}
		for (NSInteger point = 0; point < pointCount; point++) {
			minX = MIN(minX, points[point].x);
			maxX = MAX(maxX, points[point].x);
			maxY = MAX(maxY, points[point].y);
		}
	}
	return maxY > -INFINITY && isFloatingCutout();
}

// How far apart, in points, what macOS shows beside the cutout can be from it, and
// from each other, and still be taken to grow it.
static const double CutoutGrowthGap = 2;

// How far, in points, the Dynamic Island reaches past the indicator it grows to
// hold in full screen, measured on macOS 27.2.
static const double GrownCutoutPadding = 3;

// Returns the given cutout of the given window's display grown by what macOS shows
// beside it, such as the indicator that the microphone or the camera is in use,
// which the Dynamic Island grows to hold. No API tells where that is, but macOS
// shows the indicator in a window of its own above the menu bar, so the cutout
// takes in the windows of other processes above the menu bar, and above the given
// window, that show and lie in the cutout's band at the top of the display and
// reach the cutout, or each other. Windows that reach below the band, such as
// menus, are left out. The island grows evenly around the camera in full screen,
// also on the side without the indicator, so the cutout does too.
static NSRect GetGrownCutout(NSWindow *window, NSRect cutout) {
	NSScreen *primaryScreen = NSScreen.screens.firstObject;
	NSScreen *screen = window.screen;
	if (primaryScreen == nil || screen == nil) {
		return cutout;
	}

	CGWindowID windowNumber = window.windowNumber > 0 ? (CGWindowID)window.windowNumber : kCGNullWindowID;
	NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(windowNumber != kCGNullWindowID ? kCGWindowListOptionOnScreenAboveWindow : kCGWindowListOptionOnScreenOnly, windowNumber));
	NSMutableArray<NSValue *> *candidates = [NSMutableArray array];
	pid_t ownProcess = getpid();
	NSPoint mouse = [NSEvent mouseLocation];
	for (NSDictionary *info in windows) {
		CGRect bounds;
		if ([info[(id)kCGWindowOwnerPID] intValue] == ownProcess || [info[(id)kCGWindowLayer] integerValue] <= NSMainMenuWindowLevel ||
			[info[(id)kCGWindowName] isEqual:@"Cursor"] || [info[(id)kCGWindowAlpha] doubleValue] <= 0 || ![info[(id)kCGWindowBounds] isKindOfClass:[NSDictionary class]] ||
			!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)info[(id)kCGWindowBounds], &bounds)) {
			continue;
		}

		// Window bounds have their origin at the top left corner of the primary display, with y growing downwards
		NSRect frame = NSMakeRect(bounds.origin.x, NSMaxY(primaryScreen.frame) - CGRectGetMaxY(bounds), bounds.size.width, bounds.size.height);
		// The pointer is a window at the level of the indicator too, which only Screen Recording access tells the name of
		if (info[(id)kCGWindowName] == nil && NSPointInRect(mouse, frame)) {
			continue;
		}
		if (!NSIsEmptyRect(frame) && NSMinY(frame) >= NSMinY(cutout) - 0.5 && NSMaxY(frame) <= NSMaxY(screen.frame) + 0.5 && NSWidth(frame) < NSWidth(screen.frame) / 2) {
			[candidates addObject:[NSValue valueWithRect:frame]];
		}
	}

	// What reaches the cutout, or each other, decides how far the island grows
	NSRect reached = cutout;
	for (BOOL didGrow = YES; didGrow;) {
		didGrow = NO;
		for (NSUInteger index = 0; index < candidates.count; index++) {
			NSRect frame = candidates[index].rectValue;
			if (NSMinX(frame) <= NSMaxX(reached) + CutoutGrowthGap && NSMaxX(frame) >= NSMinX(reached) - CutoutGrowthGap) {
				reached = NSUnionRect(reached, frame);
				[candidates removeObjectAtIndex:index--];
				didGrow = YES;
			}
		}
	}
	if (NSEqualRects(reached, cutout)) {
		return cutout;
	}

	double center = NSMidX(cutout);
	double halfWidth = MAX(NSMaxX(reached) - center, center - NSMinX(reached)) + GrownCutoutPadding;
	return NSMakeRect(center - halfWidth, NSMinY(cutout), halfWidth * 2, NSHeight(cutout));
}

static NSRect GetLaidOutFrame(NSWindow *window);

// Returns where the camera cutout at the top of the given window's display, with
// what macOS shows beside it, reaches into the window, in points from the window's
// top left corner, and whether the cutout floats below the top edge of the
// display, or `undefined` when it does not reach into the window.
static napi_value GetWindowDisplayCutout(napi_env env, napi_callback_info info) {
	size_t argc = 1;
	napi_value argv[1];
	napi_value undefined;
	napi_get_undefined(env, &undefined);
	if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 1) {
		return undefined;
	}

	@autoreleasepool {
		NSWindow *window = GetWindow(env, argv[0]);
		NSRect cutout = GetCutout(window.screen);
		NSRect frame = GetLaidOutFrame(window);
		if (NSIsEmptyRect(cutout) || NSMaxY(frame) <= NSMinY(cutout) || NSMaxX(frame) <= NSMinX(cutout) || NSMinX(frame) >= NSMaxX(cutout)) {
			return undefined; // no cutout, or the window is clear of it
		}

		NSRect grown = GetGrownCutout(window, cutout);
		napi_value result;
		if (napi_create_object(env, &result) != napi_ok ||
			!SetNumber(env, result, "left", NSMinX(grown) - NSMinX(frame)) ||
			!SetNumber(env, result, "right", NSMaxX(grown) - NSMinX(frame)) ||
			!SetNumber(env, result, "bottom", NSMaxY(frame) - NSMinY(grown))) {
			return undefined;
		}

		napi_value floats;
		if (napi_get_boolean(env, CutoutFloats(window.screen, cutout), &floats) != napi_ok || napi_set_named_property(env, result, "floats", floats) != napi_ok) {
			return undefined;
		}
		return result;
	}
}

//#endregion

//#region Covering the menu bar in full screen

// On displays with a camera cutout, macOS keeps the menu bar in full screen:
// it places full screen windows below the menu bar, and draws the menu bar's
// black backdrop over the band it leaves, whatever presentation options the
// app asks for. Windows that cover the menu bar instead get the full height of
// the display, ask to hide the menu bar and the Dock rather than reveal them on
// hover, and are raised above the menu bar's backdrop while in full screen.
// The menu bar also holds what the cutout shows, such as Now Playing, so it
// still appears when the mouse reaches the cutout.

static char CoversMenuBarKey;
static char CreatedCoveringMenuBarKey;
static char MenuBarObserverKey;
static IMP OriginalReservesSpaceForMenuBar = nullptr;

// Whether windows being created are to cover the menu bar in full screen until they are told
// themselves: -1 when no window is being created, else 0 or 1. macOS can put a window in full
// screen as it is created and shows, such as one that opens while the app's window is in full
// screen, which decides on its frame and on the menu bar then.
static int NewWindowsCoverMenuBar = -1;

// The windows there were before windows began to be created covering the menu bar, to tell the
// ones created since.
static NSHashTable<NSWindow *> *WindowsBeforeNewWindows = nil;

// Whether the window is to cover the menu bar in full screen, on whichever display.
static bool WantsToCoverMenuBar(NSWindow *window) {
	if (window == nil) {
		return false;
	}
	NSNumber *covers = objc_getAssociatedObject(window, &CoversMenuBarKey);
	if (covers != nil) {
		return covers.boolValue;
	}
	return NewWindowsCoverMenuBar == 1 && ![WindowsBeforeNewWindows containsObject:window];
}

// Only on displays with a camera cutout: elsewhere, full screen windows already
// get the whole display, with the menu bar and the Dock appearing on hover.
static bool CoversMenuBar(NSWindow *window) {
	return WantsToCoverMenuBar(window) && !NSIsEmptyRect(GetCutout(window.screen));
}

// Replaces `-[_NSFullScreenSpace alwaysReservesSpaceForMenuBarInFullScreen]`,
// which makes full screen windows leave room for the menu bar whenever the
// display has a camera cutout.
static BOOL ReservesSpaceForMenuBar(id space, SEL selector) {
	if (CoversMenuBar(GetObject(GetObject(space, @"contentController"), @"window"))) {
		return NO;
	}
	return ((BOOL (*)(id, SEL))OriginalReservesSpaceForMenuBar)(space, selector);
}

static bool InstallReservesSpaceForMenuBarHook() {
	static bool installed = false;
	static dispatch_once_t once;
	dispatch_once(&once, ^{
		Class spaceClass = NSClassFromString(@"_NSFullScreenSpace");
		Method method = spaceClass != nil ? class_getInstanceMethod(spaceClass, NSSelectorFromString(@"alwaysReservesSpaceForMenuBarInFullScreen")) : nullptr;
		if (method == nullptr || method_getNumberOfArguments(method) != 2 || ![spaceClass instancesRespondToSelector:NSSelectorFromString(@"contentController")]) {
			return; // macOS changed, so leave it be
		}

		char returnType[8];
		method_getReturnType(method, returnType, sizeof(returnType));
		if (strcmp(returnType, @encode(BOOL)) == 0) {
			OriginalReservesSpaceForMenuBar = method_setImplementation(method, (IMP)ReservesSpaceForMenuBar);
			installed = true;
		}
	});
	return installed;
}

static NSApplicationPresentationOptions WithHiddenMenuBar(NSApplicationPresentationOptions options) {
	return (options & ~(NSApplicationPresentationAutoHideMenuBar | NSApplicationPresentationAutoHideDock)) | NSApplicationPresentationHideMenuBar | NSApplicationPresentationHideDock;
}

static NSApplicationPresentationOptions WithAutoHiddenMenuBar(NSApplicationPresentationOptions options) {
	return (options & ~(NSApplicationPresentationHideMenuBar | NSApplicationPresentationHideDock)) | NSApplicationPresentationAutoHideMenuBar | NSApplicationPresentationAutoHideDock;
}

static void SetPresentationOptions(NSApplicationPresentationOptions options) {
	@try {
		NSApp.presentationOptions = options;
	} @catch (NSException *) {
		// macOS rejects combinations it does not support, which leaves the options as they were
	}
}

static NSApplicationPresentationOptions HideMenuBar(NSWindow *window, NSApplicationPresentationOptions proposed) {
	return CoversMenuBar(window) ? WithHiddenMenuBar(proposed) : proposed;
}

// The `window:willUseFullScreenPresentationOptions:` that each hooked window
// delegate class had before, its own or inherited, if any.
static NSMutableDictionary<NSString *, NSValue *> *OriginalWillUsePresentationOptions = [NSMutableDictionary dictionary];

static NSApplicationPresentationOptions WillUseFullScreenPresentationOptions(id delegate, SEL selector, NSWindow *window, NSApplicationPresentationOptions proposed) {
	for (Class delegateClass = [delegate class]; delegateClass != nil; delegateClass = class_getSuperclass(delegateClass)) {
		NSValue *original = OriginalWillUsePresentationOptions[NSStringFromClass(delegateClass)];
		if (original != nil) {
			if (original.pointerValue != nullptr) {
				proposed = ((NSApplicationPresentationOptions (*)(id, SEL, NSWindow *, NSApplicationPresentationOptions))original.pointerValue)(delegate, selector, window, proposed);
			}
			break;
		}
	}
	return HideMenuBar(window, proposed);
}

static void InstallWillUsePresentationOptionsHook(Class delegateClass) {
	NSString *className = NSStringFromClass(delegateClass);
	if (OriginalWillUsePresentationOptions[className] != nil) {
		return;
	}

	SEL selector = @selector(window:willUseFullScreenPresentationOptions:);
	Method existing = class_getInstanceMethod(delegateClass, selector);
	IMP original = existing != nullptr ? method_getImplementation(existing) : nullptr;
	if (original == (IMP)WillUseFullScreenPresentationOptions) {
		return; // inherited from a class that is hooked already
	}
	if (!class_addMethod(delegateClass, selector, (IMP)WillUseFullScreenPresentationOptions, "Q32@0:8@16Q24")) {
		original = method_setImplementation(existing, (IMP)WillUseFullScreenPresentationOptions); // the class has its own
	}
	OriginalWillUsePresentationOptions[className] = [NSValue valueWithPointer:(const void *)original];
}

// Returns whether another app that floats its windows over others, such as Spotlight,
// Raycast or Notification Center, has the keyboard. Such windows are below the menu bar, so a
// window covering the menu bar would hide them. Such apps have no Dock icon, and either become
// the active app, or take the keyboard from the active app without becoming it, as Spotlight
// does, which leaves that app with no window of its own that has the keyboard. The app's
// `keyWindow` still returns the window that had it then, so each window is asked.
static bool OtherAppFloatsWithKeyboard() {
	if (NSApp.isActive) {
		for (NSWindow *window in NSApp.windows) {
			if (window.isKeyWindow) {
				return false;
			}
		}
		return true;
	}
	NSRunningApplication *frontmost = NSWorkspace.sharedWorkspace.frontmostApplication;
	return frontmost != nil && frontmost.processIdentifier != getpid() && frontmost.activationPolicy != NSApplicationActivationPolicyRegular;
}

// Notification Center shows its banners, and its panel, in a window of its own below the menu
// bar, which a window covering the menu bar would hide. It keeps that window off screen while it
// shows nothing, and macOS tells no other app as it shows, so its windows are looked up once and
// then asked whether they are on screen, which is far cheaper than listing all windows each time.
static NSRunningApplication *NotificationCenterApp = nil;
static CFArrayRef NotificationCenterWindowIDs = nullptr; // `CGWindowID`s, as `CGWindowListCreateDescriptionFromArray` takes them
static CFAbsoluteTime NotificationCenterWindowsSearchedAt = 0;

// How often, in seconds, Notification Center's windows are looked for again while it has none,
// such as while it is not running
static const CFTimeInterval NotificationCenterSearchInterval = 5;

// Makes Notification Center's windows be looked up again, such as when one went away or a
// display was added, which can come with a window of its own
static void ForgetNotificationCenterWindows() {
	if (NotificationCenterWindowIDs != nullptr) {
		CFRelease(NotificationCenterWindowIDs);
		NotificationCenterWindowIDs = nullptr;
	}
	NotificationCenterWindowsSearchedAt = 0;
}

static void FindNotificationCenterWindows() {
	ForgetNotificationCenterWindows();
	NotificationCenterWindowsSearchedAt = CFAbsoluteTimeGetCurrent();
	if (NotificationCenterApp == nil || NotificationCenterApp.isTerminated) {
		NotificationCenterApp = [NSRunningApplication runningApplicationsWithBundleIdentifier:@"com.apple.notificationcenterui"].firstObject;
		if (NotificationCenterApp == nil) {
			return;
		}
	}

	pid_t process = NotificationCenterApp.processIdentifier;
	NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionAll, kCGNullWindowID));
	NSMutableData *windowIDs = [NSMutableData data];
	for (NSDictionary *info in windows) {
		NSInteger layer = [info[(id)kCGWindowLayer] integerValue];
		if ([info[(id)kCGWindowOwnerPID] intValue] == process && layer > NSNormalWindowLevel && layer < NSMainMenuWindowLevel) {
			const void *windowID = (const void *)(uintptr_t)[info[(id)kCGWindowNumber] unsignedIntValue];
			[windowIDs appendBytes:&windowID length:sizeof(windowID)];
		}
	}
	if (windowIDs.length > 0) {
		NotificationCenterWindowIDs = CFArrayCreate(kCFAllocatorDefault, (const void **)windowIDs.bytes, windowIDs.length / sizeof(const void *), nullptr);
	}
}

// Returns whether Notification Center shows something, such as a banner, over the given
// window's display.
static bool NotificationCenterShowsOver(NSWindow *window) {
	NSScreen *primaryScreen = NSScreen.screens.firstObject;
	NSScreen *screen = window.screen;
	if (primaryScreen == nil || screen == nil) {
		return false;
	}

	if (NotificationCenterApp.isTerminated) {
		ForgetNotificationCenterWindows();
	}
	if (NotificationCenterWindowIDs == nullptr && CFAbsoluteTimeGetCurrent() - NotificationCenterWindowsSearchedAt >= NotificationCenterSearchInterval) {
		FindNotificationCenterWindows();
	}
	if (NotificationCenterWindowIDs == nullptr) {
		return false;
	}

	NSArray *windows = CFBridgingRelease(CGWindowListCreateDescriptionFromArray(NotificationCenterWindowIDs));
	if ((CFIndex)windows.count < CFArrayGetCount(NotificationCenterWindowIDs)) {
		ForgetNotificationCenterWindows(); // one went away, so look again next time
	}
	for (NSDictionary *info in windows) {
		CGRect bounds;
		if (![info[(id)kCGWindowIsOnscreen] boolValue] || [info[(id)kCGWindowAlpha] doubleValue] <= 0 || ![info[(id)kCGWindowBounds] isKindOfClass:[NSDictionary class]] ||
			!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)info[(id)kCGWindowBounds], &bounds)) {
			continue;
		}

		// Window bounds have their origin at the top left corner of the primary display, with y growing downwards
		NSRect frame = NSMakeRect(bounds.origin.x, NSMaxY(primaryScreen.frame) - CGRectGetMaxY(bounds), bounds.size.width, bounds.size.height);
		if (NSIntersectsRect(frame, screen.frame)) {
			return true;
		}
	}
	return false;
}

// Returns the height of the menu bar on the given display with a camera cutout, which is taller than
// the cutout's band, also while the app hides the menu bar. Measured on the display itself, as the
// app's main menu tells the height of the menu bar on the main display.
static double GetMenuBarHeight(NSScreen *screen) {
	return MAX(NSMaxY(screen.frame) - NSMaxY(screen.visibleFrame), NSHeight(GetCutout(screen)));
}

// How often, in seconds, a window covering the menu bar asks whether Notification Center shows
// something over it, so a banner can stay hidden for up to that long as it shows.
static const NSTimeInterval NotificationCenterCheckInterval = 1;

// How often, in seconds, it asks while Notification Center shows something over it, so that the
// window covers the menu bar again soon after the banner goes.
static const NSTimeInterval NotificationCenterShowingCheckInterval = 0.1;

// Follows a window that covers the menu bar into and out of full screen: notes
// whether it covers the menu bar in this full screen, which it decided on as it
// entered, and raises it above the menu bar's backdrop while it is in full screen
// on a display with a camera cutout, also as the cutout moves or the window moves
// to another display, restoring its level as it leaves. It is only raised while
// its Space is the active one or it shows, such as as its Space slides in: macOS
// does not switch to the Space of a window above the normal level as its app is
// activated, such as from the Dock or an app switcher. It is not raised while an app
// that floats its window over others, such as Spotlight, has the keyboard, or while
// Notification Center shows a banner over it, since such windows are below the menu
// bar. While raised, the mouse reaching the cutout reveals the menu bar, with
// what the cutout shows, until macOS hides the menu bar again. Stops observing
// when the window goes away.
@interface UnbrokenMenuBarObserver : NSObject
@property(nonatomic, weak) NSWindow *window;
@property(nonatomic) BOOL coversMenuBar;
@property(nonatomic) BOOL sawWillEnterFullScreen; // whether the full screen it is in or entering began while observed
- (void)adoptFullScreen;
@property(nonatomic, strong) NSNumber *levelBeforeFullScreen;
@property(nonatomic) NSWindowLevel levelSet; // the level last given to the window here
@property(nonatomic) NSRect cutout; // in screen coordinates
@property(nonatomic, strong) NSArray *mouseMonitors;
@property(nonatomic, strong) NSTimer *revealedMenuBarTimer;
@property(nonatomic) double revealedChromeBottom; // in screen coordinates
@property(nonatomic, strong) NSTimer *notificationCenterTimer;
@property(nonatomic) BOOL notificationCenterShows; // over the window, as last checked
@property(nonatomic) BOOL madeRoomForMenuBar; // whether the window's top was moved below the menu bar here
@end

@implementation UnbrokenMenuBarObserver

- (instancetype)initWithWindow:(NSWindow *)window {
	if ((self = [super init])) {
		_window = window;
		NSNotificationCenter *center = [NSNotificationCenter defaultCenter];
		[center addObserver:self selector:@selector(willEnterFullScreen:) name:NSWindowWillEnterFullScreenNotification object:window];
		[center addObserver:self selector:@selector(didEnterFullScreen:) name:NSWindowDidEnterFullScreenNotification object:window];
		[center addObserver:self selector:@selector(didResize:) name:NSWindowDidResizeNotification object:window];
		[center addObserver:self selector:@selector(willExitFullScreen:) name:NSWindowWillExitFullScreenNotification object:window];
		[center addObserver:self selector:@selector(willExitFullScreen:) name:NSWindowWillCloseNotification object:window];
		[center addObserver:self selector:@selector(screenDidChange:) name:NSApplicationDidChangeScreenParametersNotification object:nil];
		[center addObserver:self selector:@selector(screenDidChange:) name:NSWindowDidChangeScreenNotification object:window];
		[center addObserver:self selector:@selector(spaceVisibilityDidChange:) name:NSWindowDidChangeOcclusionStateNotification object:window];
		[[NSWorkspace sharedWorkspace].notificationCenter addObserver:self selector:@selector(spaceVisibilityDidChange:) name:NSWorkspaceActiveSpaceDidChangeNotification object:nil];
		[center addObserver:self selector:@selector(keyboardDidMove:) name:NSWindowDidBecomeKeyNotification object:nil];
		[center addObserver:self selector:@selector(keyboardDidMove:) name:NSWindowDidResignKeyNotification object:nil];
		[center addObserver:self selector:@selector(keyboardDidMove:) name:NSApplicationDidBecomeActiveNotification object:nil];
		[center addObserver:self selector:@selector(keyboardDidMove:) name:NSApplicationDidResignActiveNotification object:nil];
		[[NSWorkspace sharedWorkspace].notificationCenter addObserver:self selector:@selector(keyboardDidMove:) name:NSWorkspaceDidActivateApplicationNotification object:nil];
	}
	return self;
}

- (void)dealloc {
	[[NSNotificationCenter defaultCenter] removeObserver:self];
	[[NSWorkspace sharedWorkspace].notificationCenter removeObserver:self];
	[self stopWatchingCutout];
}

- (void)willEnterFullScreen:(NSNotification *)notification {
	self.sawWillEnterFullScreen = YES;
	self.coversMenuBar = WantsToCoverMenuBar(self.window); // whichever display it ends up on
}

- (void)didEnterFullScreen:(NSNotification *)notification {
	if (!self.sawWillEnterFullScreen) {
		[self adoptFullScreen];
		return;
	}
	[self followCutout];
}

// A full screen that began before the window was observed can leave room for the menu bar at
// first, and only reach the top of the display as macOS asks the window whether to cover it
- (void)didResize:(NSNotification *)notification {
	if (!self.sawWillEnterFullScreen && !self.coversMenuBar) {
		[self adoptFullScreen];
	}
}

// Follows a full screen that began before the window was observed, such as of a window that macOS
// puts in full screen as it first shows, because it opens while the app's window is in full screen.
// It covers the menu bar if it reaches the top of the display, as it does when it was asked to
// before macOS placed it. Done again as it finishes entering, if it was still on its way.
- (void)adoptFullScreen {
	NSWindow *window = self.window;
	bool createdCovering = [objc_getAssociatedObject(window, &CreatedCoveringMenuBarKey) boolValue] || (NewWindowsCoverMenuBar == 1 && ![WindowsBeforeNewWindows containsObject:window]); // also while it is still being created
	if (!createdCovering) {
		return; // the window's full screen began before it was asked to cover the menu bar, which takes effect next time
	}
	if ((window.styleMask & NSWindowStyleMaskFullScreen) == 0) {
		return; // it will tell as it enters full screen, if it is entering it
	}
	self.coversMenuBar = WantsToCoverMenuBar(window) && window.screen != nil && NSMaxY(GetLaidOutFrame(window)) >= NSMaxY(window.screen.frame) - 0.5; // also while moved below the menu bar for a banner
	[self followCutout];
}

// The cutout moves when the display's resolution changes, which it can in full screen, and
// comes and goes as the window moves to another display, such as with its Space
- (void)screenDidChange:(NSNotification *)notification {
	if ([notification.name isEqualToString:NSApplicationDidChangeScreenParametersNotification]) {
		ForgetNotificationCenterWindows(); // a display added can come with a window of Notification Center's own
	}
	if (self.coversMenuBar && (self.window.styleMask & NSWindowStyleMaskFullScreen) != 0) {
		[self followCutout];
	}
}

// Covers the menu bar of the display the window is on: on a display with a cutout, keeps
// the window above the menu bar's backdrop and watches the mouse reach the cutout, and on
// other displays, lets the menu bar appear as it does over other full screen windows
- (void)followCutout {
	NSWindow *window = self.window;
	NSRect cutout = self.coversMenuBar ? GetCutout(window.screen) : NSZeroRect;
	if (NSIsEmptyRect(cutout)) {
		if (self.levelBeforeFullScreen != nil) {
			[self stopCoveringMenuBar];
			if ([self presentsFullScreen]) {
				SetPresentationOptions(WithAutoHiddenMenuBar(NSApp.presentationOptions));
			}
		}
		return;
	}

	self.cutout = cutout;
	NSWindowLevel aboveMenuBar = NSMainMenuWindowLevel + 1;
	if (self.levelBeforeFullScreen == nil && window.level < aboveMenuBar) {
		if ([self presentsFullScreen]) {
			SetPresentationOptions(WithHiddenMenuBar(NSApp.presentationOptions)); // already so as the window entered full screen on this display
		}
		self.levelBeforeFullScreen = @(window.level);
		[self updateLevel];
	}
	if (self.levelBeforeFullScreen != nil && self.mouseMonitors == nil) {
		[self watchCutout];
	}
}

- (void)stopCoveringMenuBar {
	[self followLevelChange];
	[self stopWatchingCutout];
	if (self.levelBeforeFullScreen != nil) {
		[self setWindowLevel:self.levelBeforeFullScreen.integerValue];
		self.levelBeforeFullScreen = nil;
	}
	self.madeRoomForMenuBar = NO; // the window leaves full screen, or the display has no cutout, so macOS decides on its frame
}

// Keeps a level the window was given meanwhile, such as by pinning it on top, as the one to
// restore, rather than the one it had as it entered full screen
- (void)followLevelChange {
	if (self.levelBeforeFullScreen == nil) {
		return;
	}
	if (self.window.level != self.levelSet) {
		self.levelBeforeFullScreen = @(self.window.level);
	}
}

// Above the menu bar's backdrop, or higher if the window was asked to be
- (NSWindowLevel)coveringLevel {
	return MAX(NSMainMenuWindowLevel + 1, self.levelBeforeFullScreen.integerValue);
}

- (void)setWindowLevel:(NSWindowLevel)level {
	self.levelSet = level;
	self.window.level = level;
}

// Covers the menu bar while the window's Space is the active one or the window shows, unless
// the menu bar is revealed, a floating window of another app has the keyboard or Notification
// Center shows something over the window, and has the
// level it had before full screen otherwise. The window shows as soon as its Space starts to
// slide in, such as with the trackpad, while its Space only becomes the active one once it is
// all in.
- (void)updateLevel {
	NSWindow *window = self.window;
	BOOL shows = (window.occlusionState & NSWindowOcclusionStateVisible) != 0;
	BOOL onScreen = self.revealedMenuBarTimer == nil && (window.isOnActiveSpace || shows);
	BOOL floatsOver = onScreen && (self.notificationCenterShows || OtherAppFloatsWithKeyboard());
	[self setWindowLevel:onScreen && !floatsOver ? [self coveringLevel] : self.levelBeforeFullScreen.integerValue];
	if (self.revealedMenuBarTimer == nil) {
		// The frame stays while the menu bar is revealed, and is decided as it hides, and the window
		// only moves down once its Space is the active one, not as it slides in with a swipe that can
		// be taken back
		[self makeRoomForMenuBar:floatsOver && window.isOnActiveSpace];
	}
}

// Moves the window's top below the menu bar while it is dropped below the menu bar for something
// of another app that floats over it, so that the menu bar's backdrop, which then shows over the
// window, leaves its title bar be, as it does in full screen on a display without a cutout. Gives
// the window the whole display back as that goes. Not done as the mouse reveals the menu bar, which
// covers the top of full screen windows, nor when the window's Space is not the active one. Only
// the top moves, so that a window sharing the display in Split View keeps its side.
- (void)makeRoomForMenuBar:(BOOL)makesRoom {
	if (!makesRoom && !self.madeRoomForMenuBar) {
		return; // the frame is macOS's to decide
	}

	NSWindow *window = self.window;
	NSScreen *screen = window.screen;
	if (screen == nil) {
		return;
	}
	self.madeRoomForMenuBar = makesRoom;
	NSRect frame = window.frame;
	frame.size.height = NSMaxY(screen.frame) - (makesRoom ? GetMenuBarHeight(screen) : 0) - NSMinY(frame);
	if (!NSEqualRects(window.frame, frame)) {
		[window setFrame:frame display:YES animate:NO];
	}
}

// Follows the keyboard moving to or from a floating window of another app, such as Spotlight's.
// The keyboard moves between the app's own windows by one resigning it before another takes it,
// so this waits for it to settle, rather than drop the window below the menu bar in between.
- (void)keyboardDidMove:(NSNotification *)notification {
	if (self.levelBeforeFullScreen == nil) {
		return;
	}
	__weak UnbrokenMenuBarObserver *weakSelf = self;
	dispatch_async(dispatch_get_main_queue(), ^{
		UnbrokenMenuBarObserver *strongSelf = weakSelf;
		if (strongSelf != nil && strongSelf.levelBeforeFullScreen != nil) {
			[strongSelf followLevelChange];
			[strongSelf updateLevel];
		}
	});
}

// macOS only switches to the window's Space when it is at the level it had before full screen
- (void)spaceVisibilityDidChange:(NSNotification *)notification {
	if (self.levelBeforeFullScreen == nil) {
		return;
	}
	if (self.notificationCenterTimer != nil) {
		[self followNotificationCenter]; // whether a banner shows over the window as it comes or goes
	}
	[self followLevelChange];
	[self updateLevel];
}

// Follows a level the window was just given elsewhere, such as by pinning it on top, which
// would drop it below the menu bar's backdrop: restores that level as it leaves full screen,
// and keeps it covering until then, unless the menu bar is revealed or the window's Space
// is not the active one
- (void)windowLevelDidChange {
	if (self.levelBeforeFullScreen == nil) {
		return;
	}
	[self followLevelChange];
	[self updateLevel];
}

- (void)willExitFullScreen:(NSNotification *)notification {
	self.sawWillEnterFullScreen = NO;
	self.coversMenuBar = NO;
	[self stopCoveringMenuBar];
}

// The cutout belongs to the menu bar, which another process draws, so the mouse
// is watched as it moves over other processes' windows too.
- (void)watchCutout {
	__weak UnbrokenMenuBarObserver *weakSelf = self;
	void (^onMouseMoved)(void) = ^{
		UnbrokenMenuBarObserver *strongSelf = weakSelf;
		if (strongSelf != nil && strongSelf.revealedMenuBarTimer == nil && [strongSelf presentsFullScreen] && NSPointInRect([NSEvent mouseLocation], strongSelf.cutout)) {
			[strongSelf revealMenuBar];
		}
	};
	id localMonitor = [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskMouseMoved handler:^NSEvent *(NSEvent *event) {
		onMouseMoved();
		return event;
	}];
	id globalMonitor = [NSEvent addGlobalMonitorForEventsMatchingMask:NSEventMaskMouseMoved handler:^(NSEvent *) {
		onMouseMoved();
	}];
	self.mouseMonitors = [NSArray arrayWithObjects:localMonitor, globalMonitor, nil];

	[self followNotificationCenter];
	[self watchNotificationCenter];
}

// Asks whether Notification Center shows something over the window, more often while it does
- (void)watchNotificationCenter {
	[self.notificationCenterTimer invalidate];
	NSTimeInterval interval = self.notificationCenterShows ? NotificationCenterShowingCheckInterval : NotificationCenterCheckInterval;
	__weak UnbrokenMenuBarObserver *weakSelf = self;
	self.notificationCenterTimer = [NSTimer timerWithTimeInterval:interval repeats:YES block:^(NSTimer *) {
		[weakSelf followNotificationCenter];
	}];
	self.notificationCenterTimer.tolerance = interval / 4;
	[NSRunLoop.currentRunLoop addTimer:self.notificationCenterTimer forMode:NSRunLoopCommonModes]; // also while a menu is open
}

// Drops the window below the menu bar while Notification Center shows something over it, and
// raises it again as that goes
- (void)followNotificationCenter {
	// Nothing shows over the window while it is on a Space that is not the active one, which also
	// slows the checks down until the window shows again
	NSWindow *window = self.window;
	BOOL shows = (window.isOnActiveSpace || (window.occlusionState & NSWindowOcclusionStateVisible) != 0) && NotificationCenterShowsOver(window);
	if (shows == self.notificationCenterShows) {
		return;
	}
	self.notificationCenterShows = shows;
	if (self.notificationCenterTimer != nil) {
		[self watchNotificationCenter];
	}
	if (self.revealedMenuBarTimer == nil) {
		[self followLevelChange];
		[self updateLevel];
	}
}

- (void)stopWatchingCutout {
	for (id monitor in self.mouseMonitors) {
		[NSEvent removeMonitor:monitor];
	}
	self.mouseMonitors = nil;
	[self.notificationCenterTimer invalidate];
	self.notificationCenterTimer = nil;
	self.notificationCenterShows = NO;
	[self.revealedMenuBarTimer invalidate];
	self.revealedMenuBarTimer = nil;
}

// Lets the menu bar appear as it does over other full screen windows: macOS
// reveals it while the mouse is at the top of the screen, which it is.
- (void)revealMenuBar {
	[self followLevelChange];
	SetPresentationOptions(WithAutoHiddenMenuBar(NSApp.presentationOptions));
	[self setWindowLevel:self.levelBeforeFullScreen.integerValue];

	// The strip with the window's buttons comes down below the menu bar, but its
	// frame does not follow it there, so only its height tells where it ends
	NSWindow *window = self.window;
	double stripHeight = 0;
	Class stripClass = NSClassFromString(@"NSToolbarFullScreenWindow");
	for (NSWindow *other in NSApp.windows) {
		if (stripClass != nil && [other isKindOfClass:stripClass] && other.screen == window.screen) {
			stripHeight = MAX(stripHeight, NSHeight(other.frame));
		}
	}
	self.revealedChromeBottom = MIN(NSMinY(self.cutout), NSMaxY(window.screen.frame) - NSApp.mainMenu.menuBarHeight - stripHeight);

	__weak UnbrokenMenuBarObserver *weakSelf = self;
	self.revealedMenuBarTimer = [NSTimer scheduledTimerWithTimeInterval:0.1 repeats:YES block:^(NSTimer *) {
		[weakSelf followRevealedMenuBar];
	}];
}

// Covers the menu bar again once the mouse is below what macOS revealed, the
// menu bar and the strip with the window's buttons that comes down with it, and
// macOS has hidden the menu bar, which it keeps while its menus or what the
// cutout shows are open.
- (void)followRevealedMenuBar {
	if ([NSMenu menuBarVisible] || [NSEvent mouseLocation].y >= self.revealedChromeBottom) {
		return;
	}

	[self followLevelChange];
	[self.revealedMenuBarTimer invalidate];
	self.revealedMenuBarTimer = nil;
	if ([self presentsFullScreen]) {
		SetPresentationOptions(WithHiddenMenuBar(NSApp.presentationOptions));
	}
	[self updateLevel];
}

// The presentation options belong to the whole application, so only the full screen window
// being presented changes them: another window's full screen may be in front by now, which
// macOS gives the options it entered full screen with.
- (BOOL)presentsFullScreen {
	NSWindow *window = self.window;
	return window.isOnActiveSpace && (window.isMainWindow || window.isKeyWindow);
}

@end

// Returns the frame the given window lays out for: the whole display while its top is moved below the
// menu bar for a moment, so that its title bar keeps its place beside the cutout, only lower.
static NSRect GetLaidOutFrame(NSWindow *window) {
	UnbrokenMenuBarObserver *observer = window != nil ? objc_getAssociatedObject(window, &MenuBarObserverKey) : nil;
	NSRect frame = window.frame;
	if (observer.madeRoomForMenuBar && window.screen != nil) {
		frame.size.height = NSMaxY(window.screen.frame) - NSMinY(frame);
	}
	return frame;
}

// Tells the given window's full screen that its level was just changed elsewhere.
static napi_value WindowLevelDidChange(napi_env env, napi_callback_info info) {
	size_t argc = 1;
	napi_value argv[1];
	napi_value undefined;
	napi_get_undefined(env, &undefined);
	if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 1) {
		return undefined;
	}

	@autoreleasepool {
		NSWindow *window = GetWindow(env, argv[0]);
		UnbrokenMenuBarObserver *observer = window != nil ? objc_getAssociatedObject(window, &MenuBarObserverKey) : nil;
		[observer windowLevelDidChange];
		return undefined;
	}
}

// Returns whether the given window covers the menu bar in the full screen it is in, on the
// display it is on.
static napi_value GetWindowCoversMenuBar(napi_env env, napi_callback_info info) {
	size_t argc = 1;
	napi_value argv[1];
	napi_value result;
	napi_get_boolean(env, false, &result);
	if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 1) {
		return result;
	}

	@autoreleasepool {
		NSWindow *window = GetWindow(env, argv[0]);
		UnbrokenMenuBarObserver *observer = window != nil ? objc_getAssociatedObject(window, &MenuBarObserverKey) : nil;
		bool coversMenuBar = observer.coversMenuBar && (window.styleMask & NSWindowStyleMaskFullScreen) != 0 && !NSIsEmptyRect(GetCutout(window.screen));
		napi_get_boolean(env, coversMenuBar, &result);
		return result;
	}
}

// Makes the given window cover the menu bar when it is in full screen, or stop
// doing so. Returns whether macOS lets it.
static napi_value SetCoversMenuBarInFullScreen(napi_env env, napi_callback_info info) {
	size_t argc = 2;
	napi_value argv[2];
	napi_value result;
	napi_get_boolean(env, false, &result);
	bool enabled = false;
	if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 2 || napi_get_value_bool(env, argv[1], &enabled) != napi_ok) {
		return result;
	}

	@autoreleasepool {
		NSWindow *window = GetWindow(env, argv[0]);
		if (window == nil) {
			return result;
		}

		if (!enabled) {
			objc_setAssociatedObject(window, &CoversMenuBarKey, @NO, OBJC_ASSOCIATION_RETAIN_NONATOMIC); // keep observing, to restore the level of a window in full screen
			napi_get_boolean(env, true, &result);
			return result;
		}

		if (window.delegate == nil || !InstallReservesSpaceForMenuBarHook()) {
			return result;
		}

		InstallWillUsePresentationOptionsHook([(id)window.delegate class]);
		objc_setAssociatedObject(window, &CoversMenuBarKey, @YES, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
		if (objc_getAssociatedObject(window, &MenuBarObserverKey) == nil) {
			UnbrokenMenuBarObserver *observer = [[UnbrokenMenuBarObserver alloc] initWithWindow:window];
			objc_setAssociatedObject(window, &MenuBarObserverKey, observer, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
			[observer adoptFullScreen]; // a window may be in full screen already as it is set up
		}
		napi_get_boolean(env, true, &result);
		return result;
	}
}

// Makes the windows created until it is called again cover the menu bar in full screen, or not,
// until they are told themselves, or stops doing so for `undefined`.
static napi_value SetNewWindowsCoverMenuBarInFullScreen(napi_env env, napi_callback_info info) {
	size_t argc = 1;
	napi_value argv[1];
	napi_value undefined;
	napi_get_undefined(env, &undefined);
	bool enabled = false;
	napi_valuetype type = napi_undefined;
	if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 1 || napi_typeof(env, argv[0], &type) != napi_ok || type != napi_boolean || napi_get_value_bool(env, argv[0], &enabled) != napi_ok) {
		@autoreleasepool {
			// Marks the windows created covering the menu bar, whose full screen may have begun before
			// they were told themselves, so that they follow it
			if (NewWindowsCoverMenuBar == 1) {
				for (NSWindow *window in NSApp.windows) {
					if (![WindowsBeforeNewWindows containsObject:window]) {
						objc_setAssociatedObject(window, &CreatedCoveringMenuBarKey, @YES, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
					}
				}
			}
			NewWindowsCoverMenuBar = -1;
			WindowsBeforeNewWindows = nil;
			return undefined;
		}
	}

	@autoreleasepool {
		NewWindowsCoverMenuBar = enabled && InstallReservesSpaceForMenuBarHook() ? 1 : 0;
		WindowsBeforeNewWindows = [NSHashTable weakObjectsHashTable];
		for (NSWindow *window in NSApp.windows) {
			[WindowsBeforeNewWindows addObject:window];

			// A new window's delegate is of the same class as other windows', which asks to hide
			// the menu bar as the window enters full screen
			if (NewWindowsCoverMenuBar == 1 && window.delegate != nil) {
				InstallWillUsePresentationOptionsHook([(id)window.delegate class]);
			}
		}
		return undefined;
	}
}

//#endregion

NAPI_MODULE_INIT() {
	struct { const char *name; napi_callback callback; } functions[] = {
		{ "getWindowCornerRadii", GetWindowCornerRadii },
		{ "getWindowDisplayCutout", GetWindowDisplayCutout },
		{ "setCoversMenuBarInFullScreen", SetCoversMenuBarInFullScreen },
		{ "getWindowCoversMenuBar", GetWindowCoversMenuBar },
		{ "windowLevelDidChange", WindowLevelDidChange },
		{ "setNewWindowsCoverMenuBarInFullScreen", SetNewWindowsCoverMenuBarInFullScreen },
	};
	for (const auto &function : functions) {
		napi_value value;
		if (napi_create_function(env, function.name, NAPI_AUTO_LENGTH, function.callback, nullptr, &value) != napi_ok ||
			napi_set_named_property(env, exports, function.name, value) != napi_ok) {
			return nullptr;
		}
	}
	return exports;
}

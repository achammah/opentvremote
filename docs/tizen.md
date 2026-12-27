# Inside a Samsung TV's app

A Samsung TV with Tizen can run a small program in the background of a web app. Your app's package then holds this program, and no computer is needed. Only pairing, typing and the record of the buttons were tried this way, on one TV of 2017 with Tizen 3.0.

You need Tizen Studio, an app of your own, and a certificate for your TV. Samsung's pages explain these.

1. **Copy the program** into your app's folder, at its root: `service.js`, `receiver.js`, `lib/` and `drivers/samsung.js`.

2. **Write one token twice.** Take a new random text of 32 letters and digits or more for each package. Put it in `lib/app-token.txt`, with no line break, and where your page reads it. Without it no page can take part and nothing is kept over a restart.

3. **Tell config.xml** about the program. `yourpackage` is the package id in your `<tizen:application>`:

       <feature name="http://tizen.org/feature/web.service" />
       <tizen:privilege name="http://tizen.org/privilege/internet" />
       <tizen:privilege name="http://tizen.org/privilege/application.launch" />
       <tizen:privilege name="http://developer.samsung.com/privilege/network.public" />
       <tizen:service id="yourpackage.Remote">
         <tizen:content src="service.js" />
         <tizen:name>Remote</tizen:name>
         <tizen:description>Receives the iPhone's remote</tizen:description>
       </tizen:service>

4. **Start it from the page.** Starting it again while it runs does no harm:

       tizen.application.launchAppControl(
         new tizen.ApplicationControl('http://tizen.org/appcontrol/operation/service'),
         'yourpackage.Remote', function () {}, function (e) { console.log(e.name); });

5. **Let the page take part**, as [page.md](page.md) says. It must show the pairing code: the iPhone asks for it.

The iPhone shows the TV as "Samsung"; `setName` in `service.js` changes that.

The pairing is kept in `remote-state.json`, in the package's `data` folder, or beside `service.js` when that cannot be written. Which of the two a TV allows was not tried. The status on port 8822 tells it (`folder`, `keeping`) when `lib/status-token.txt` holds a token and the request carries it.

The engine of these TVs is Node 4.4.3: no `let`, no arrow functions, no `Buffer.from`. `sh test/forbidden-check.sh` finds what it refuses.

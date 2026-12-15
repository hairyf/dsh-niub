```powershell
$home='./temp/.dsh'; Remove-Item $home ...
```

long time later...

**F**k! My Data！**

One wrong PowerShell line is enough. `dsh-niub` hides the preset `pwsh` tool in Windows DeepSeek Harness and replaces it with a native Niubash `bash` tool.

<h1 align='center'>
<samp>dsh-niub</samp>
</h1>

<p align='center'>
  <samp>Just Bash, no Pwsh</samp>
<br>
<br>
<a href='https://www.npmjs.com/package/dsh-niub'>
<img src='https://img.shields.io/npm/v/dsh-niub?color=333&labelColor=555&style=flat-square' alt='version'/>
</a>
</p>

## Usage

```bash
dsh plugin --profile web add dsh-niub
```

Restart DSH. Every preset hides `pwsh` and gets `bash` backed by the bundled Niubash runtime. No configuration.

## License

[MIT](./LICENSE)

Thanks to [Niubash](https://github.com/unixwin/niubash), [dsh-niubash](https://github.com/DreamYuande/dsh-niubash), and [dsh-ops](https://github.com/T-Auto/dsh-ops).

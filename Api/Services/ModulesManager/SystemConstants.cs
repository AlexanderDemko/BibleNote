namespace BibleNote.Services.ModulesManager
{
    public static class SystemConstants
    {
        public const string ToolsName = "BibleNote";
        public const string NotEmptyVerseContentSymbol = "[]";
        public const string ManifestFileName = "manifest.xml";
        public const string BibleContentFileName = "bible.xml";
        public const string ModuleFileExtension = ".bnm";


        // Directory names
        public const string TempDirectoryName = "Temp";
        public const string CacheDirectoryName = "Cache";
        public const string ModulesDirectoryName = "Modules";
        public const string ModulesPackagesDirectoryName = "ModulesPackages";

        public static string NormalizeModuleShortName(string moduleShortName)
        {
            return string.Equals(moduleShortName, "rst-strong", System.StringComparison.OrdinalIgnoreCase) ? "rst" : moduleShortName;
        }
    }
}

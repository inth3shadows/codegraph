class Reader
{
    int Handling
    {
        set
        {
            if (value < 0 ||
#if HAVE_DATE_TIME_OFFSET
                value > Handling.Offset
#else
                value > Handling.DateTime
#endif
                )
            {
                throw Error();
            }
            Keep(value);
        }
    }
    void Keep(int v) { }
}
